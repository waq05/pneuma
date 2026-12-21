/**
 * 实时看屏的桌面胶囊窗口（桌面主进程侧）。
 *
 * ## 它做什么
 *
 * - 在主屏（或上次位置）右上角显示一枚透明圆角胶囊：状态点、状态文案、单行输入、
 *   麦克风/看一眼/停止/展开按钮；展开后显示最新回复、活动日志、确认卡与设置入口。
 * - 窗口置顶、不进任务栏、可拖动、默认不抢焦点；用 koffi 调
 *   `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` 把自己排除出屏幕采集。
 * - 用户操作经胶囊 preload 发回主进程，校验动作白名单后转发给主窗口渲染层
 *   （原生事件 `live-capsule-action`）；渲染层的状态经 `updateLiveCapsule` 推给胶囊。
 * - 位置/展开状态写 `~/.dsc/live-capsule.json`，切显示器或分辨率变化时钳制回可见区域。
 *
 * ## 与叠加层的分工
 *
 * 叠加层（`live-overlay.ts`）是全屏点击穿透的 canvas，只画标注/墨迹；胶囊是独立的小
 * 交互窗口，能聚焦输入、点按钮、拖动。两者生命周期都由渲染层 controller 统一收放。
 *
 * @module desktop/main/live-capsule
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from 'electron'
import { dscHome } from './dsc-core.js'
import { excludeWindowFromCapture } from './live-overlay.js'

export interface LiveRect {
  x: number
  y: number
  width: number
  height: number
}

export interface LiveCapsuleWindowState {
  shown: boolean
  bounds: LiveRect | null
  excludedFromCapture: boolean
  excludeError?: string
}

const CAPSULE_WIDTH = 500
const CAPSULE_COLLAPSED_HEIGHT = 64
const CAPSULE_EXPANDED_HEIGHT = 400
const CAPSULE_ACTIONS = new Set([
  'submit',
  'observe',
  'stop',
  'confirm',
  'reject',
  'mic-toggle',
  'overlay-toggle',
  'expand',
  'collapse',
  'settings',
  'clear',
  'context',
  'planner-hold',
  'system-audio-toggle',
  'readback-toggle',
])

let capsuleWindow: BrowserWindow | null = null
let targetWindow: BrowserWindow | null = null
let currentState: Record<string, unknown> | null = null
let expanded = false
let excluded = false
let excludeError: string | undefined
let ipcRegistered = false
let loading = false
let pendingState: unknown = null

interface SavedCapsule {
  x?: number
  y?: number
  expanded?: boolean
}

function stateFile(): string {
  return join(dscHome(), 'live-capsule.json')
}

function readSaved(): SavedCapsule {
  try {
    if (!existsSync(stateFile())) return {}
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as unknown
    if (raw === null || typeof raw !== 'object') return {}
    const record = raw as Record<string, unknown>
    const result: SavedCapsule = {}
    if (typeof record['x'] === 'number' && Number.isFinite(record['x'])) result.x = record['x']
    if (typeof record['y'] === 'number' && Number.isFinite(record['y'])) result.y = record['y']
    if (typeof record['expanded'] === 'boolean') result.expanded = record['expanded']
    return result
  } catch {
    return {}
  }
}

function saveState(patch: SavedCapsule): void {
  try {
    const next = { ...readSaved(), ...patch }
    writeFileSync(stateFile(), `${JSON.stringify(next)}\n`, 'utf8')
  } catch {
    // 存位置失败不影响胶囊使用
  }
}

/** 把窗口矩形钳制到当前可见显示器内（选重叠最大的显示器）。 */
function clampRect(x: number, y: number, width: number, height: number): LiveRect {
  const displays = screen.getAllDisplays()
  if (displays.length === 0) return { x: Math.round(x), y: Math.round(y), width, height }
  let best = displays[0]!
  let bestArea = -1
  for (const display of displays) {
    const area = display.workArea
    const overlapW = Math.max(0, Math.min(x + width, area.x + area.width) - Math.max(x, area.x))
    const overlapH = Math.max(0, Math.min(y + height, area.y + area.height) - Math.max(y, area.y))
    const overlap = overlapW * overlapH
    if (overlap > bestArea) {
      bestArea = overlap
      best = display
    }
  }
  const area = best.workArea
  const clampedX = Math.min(Math.max(x, area.x), Math.max(area.x, area.x + area.width - width))
  const clampedY = Math.min(Math.max(y, area.y), Math.max(area.y, area.y + area.height - height))
  return { x: Math.round(clampedX), y: Math.round(clampedY), width, height }
}

/**
 * 默认位置：主屏工作区右上角，距右 12px；下移 88px 避开浏览器标签栏 / 地址栏与右上角
 * 窗口控制按钮（约 80–90 DIP）的常用区域，也避免默认挡住地址栏中间。
 */
function defaultRect(height: number): LiveRect {
  const primary = screen.getPrimaryDisplay()
  const area = primary.workArea
  const margin = 12
  const topInset = 88
  const maxX = area.x + area.width - CAPSULE_WIDTH - margin
  const maxY = area.y + area.height - height
  return {
    x: Math.round(Math.max(area.x, maxX)),
    y: Math.round(Math.min(Math.max(area.y, area.y + topInset), Math.max(area.y, maxY))),
    width: CAPSULE_WIDTH,
    height,
  }
}

function initialRect(height: number): LiveRect {
  const saved = readSaved()
  if (typeof saved.x === 'number' && typeof saved.y === 'number') {
    return clampRect(saved.x, saved.y, CAPSULE_WIDTH, height)
  }
  return defaultRect(height)
}

function windowHeight(): number {
  return expanded ? CAPSULE_EXPANDED_HEIGHT : CAPSULE_COLLAPSED_HEIGHT
}

function capsuleHtml(): string {
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<style>
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; color: #f4f4f5; }
#capsule { margin: 2px; border-radius: 16px; background: rgba(26, 27, 31, 0.94); border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 10px 28px rgba(0,0,0,0.42); display: flex; flex-direction: column; overflow: hidden; -webkit-app-region: drag; }
#capsule.expanded { height: calc(100vh - 4px); }
.top { display: flex; align-items: center; gap: 8px; min-height: 46px; padding: 6px 9px; -webkit-app-region: drag; }
.dot { width: 10px; height: 10px; border-radius: 999px; flex: 0 0 auto; background: #9ca3af; box-shadow: 0 0 0 3px rgba(255,255,255,0.06); }
.dot.green { background: #22c55e; }
.dot.blue { background: #3b82f6; }
.dot.yellow { background: #f59e0b; }
.dot.red { background: #ef4444; }
.status { font-size: 12px; font-weight: 650; max-width: 120px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 0 auto; }
.input-wrap { position: relative; flex: 1 1 auto; min-width: 80px; display: flex; align-items: center; }
#input { width: 100%; height: 32px; border-radius: 9px; border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.08); color: #f4f4f5; padding: 0 10px; font-size: 13px; outline: none; -webkit-app-region: no-drag; }
#input:focus { border-color: rgba(96,165,250,0.8); background: rgba(255,255,255,0.12); }
#input:disabled { opacity: 0.55; }
#level { position: absolute; left: 4px; bottom: 2px; height: 2px; width: 0; background: #22c55e; border-radius: 2px; transition: width 80ms linear; pointer-events: none; }
.btns { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; -webkit-app-region: no-drag; }
.btn { width: 30px; height: 30px; border-radius: 8px; border: 0; background: transparent; color: #d4d4d8; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
.btn:hover { background: rgba(255,255,255,0.12); color: #fff; }
.btn.on { color: #60a5fa; }
.btn.stop { color: #f87171; }
.btn:disabled { opacity: 0.4; cursor: default; }
.btn:focus-visible, .footer button:focus-visible, #context-save:focus-visible, #confirm:focus-visible, #reject:focus-visible, #input:focus-visible, #context-input:focus-visible { outline: 2px solid rgba(96,165,250,0.9); outline-offset: 1px; }
.btn svg { width: 16px; height: 16px; display: block; }
.reply { padding: 0 12px 6px 28px; font-size: 12px; color: #d4d4d8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: none; }
#error { padding: 0 12px 6px 12px; font-size: 12px; color: #fca5a5; display: none; white-space: pre-wrap; }
.panel { display: none; flex-direction: column; gap: 8px; padding: 8px 10px 10px; border-top: 1px solid rgba(255,255,255,0.1); overflow: hidden; min-height: 0; flex: 1 1 auto; -webkit-app-region: no-drag; }
#capsule.expanded .panel { display: flex; }
.meta { display: flex; align-items: center; gap: 8px; font-size: 11px; color: #a1a1aa; }
.meta .spacer { flex: 1 1 auto; }
.confirm { display: none; flex-direction: column; gap: 6px; padding: 8px; border-radius: 10px; border: 1px solid rgba(245,158,11,0.55); background: rgba(245,158,11,0.12); }
.confirm-reason { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: #fde68a; font-weight: 600; }
.confirm-countdown { opacity: 0.8; font-weight: 500; flex: 0 0 auto; }
.confirm-actions { margin: 0; padding-left: 18px; font-size: 12px; color: #e4e4e7; max-height: 84px; overflow-y: auto; }
.confirm-btns { display: flex; gap: 8px; }
.confirm-btns button { flex: 1 1 0; height: 28px; border-radius: 8px; border: 0; font-size: 12px; font-weight: 600; cursor: pointer; }
#confirm { background: #22c55e; color: #052e16; }
#reject { background: rgba(255,255,255,0.14); color: #f4f4f5; }
.log-title { font-size: 11px; color: #a1a1aa; }
.context { display: flex; gap: 6px; align-items: stretch; flex: 0 0 auto; }
#context-input { flex: 1 1 auto; min-height: 40px; max-height: 64px; resize: vertical; border-radius: 8px; border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.08); color: #f4f4f5; padding: 5px 8px; font-size: 12px; font-family: inherit; outline: none; -webkit-app-region: no-drag; }
#context-input:focus { border-color: rgba(96,165,250,0.8); background: rgba(255,255,255,0.12); }
#context-save { flex: 0 0 auto; height: 28px; padding: 0 9px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.06); color: #d4d4d8; font-size: 11px; cursor: pointer; -webkit-app-region: no-drag; }
#context-save:hover { background: rgba(255,255,255,0.12); color: #fff; }
#log { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; padding-right: 2px; }
.log-row { display: flex; gap: 6px; font-size: 12px; line-height: 1.4; }
.log-role { flex: 0 0 auto; min-width: 30px; font-weight: 650; color: #a1a1aa; }
.log-role.user { color: #60a5fa; }
.log-role.assistant { color: #f4f4f5; }
.log-role.action { color: #67e8f9; }
.log-role.blocked { color: #fca5a5; }
.log-text { white-space: pre-wrap; word-break: break-word; color: #e4e4e7; }
.footer { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; flex-wrap: wrap; }
.footer label { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: #a1a1aa; cursor: pointer; }
.footer button { height: 26px; padding: 0 9px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.16); background: transparent; color: #d4d4d8; font-size: 11px; cursor: pointer; }
.footer button:hover { background: rgba(255,255,255,0.1); }
</style></head><body>
<div id="capsule" role="dialog" aria-label="Live screen capsule">
  <div class="top">
    <span id="dot" class="dot gray" aria-hidden="true"></span>
    <span id="status" class="status" role="status" aria-live="polite"></span>
    <div class="input-wrap">
      <input id="input" type="text" maxlength="2000" autocomplete="off" spellcheck="false" aria-label="Command input">
      <span id="level" aria-hidden="true"></span>
    </div>
    <div class="btns">
      <button id="mic" class="btn" type="button" title="Mute" aria-label="Mute"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg></button>
      <button id="observe" class="btn" type="button" title="Observe" aria-label="Observe"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></button>
      <button id="stop" class="btn stop" type="button" title="Stop" aria-label="Stop"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg></button>
      <button id="expand" class="btn" type="button" title="Expand" aria-label="Expand"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg></button>
    </div>
  </div>
  <div id="reply" class="reply"></div>
  <div id="error" role="alert"></div>
  <div class="panel">
    <div class="meta"><span id="model"></span><span class="spacer"></span><span id="auth-note"></span></div>
    <div id="confirm-card" class="confirm" role="alertdialog" aria-modal="false" aria-labelledby="confirm-reason-text">
      <div id="confirm-reason" class="confirm-reason"><span id="confirm-reason-text"></span><span id="confirm-countdown" class="confirm-countdown" aria-live="polite"></span></div>
      <ul id="confirm-actions" class="confirm-actions"></ul>
      <div class="confirm-btns">
        <button id="confirm" type="button">Allow</button>
        <button id="reject" type="button">Reject</button>
      </div>
    </div>
    <div class="context">
      <textarea id="context-input" rows="2" maxlength="8000" spellcheck="false" aria-label="Session context"></textarea>
      <button id="context-save" type="button">Save</button>
    </div>
    <div class="log-title" id="log-title">Activity</div>
    <div id="log" role="log" aria-live="polite"></div>
    <div class="footer">
      <label><input id="overlay-toggle" type="checkbox"> <span id="overlay-label"></span></label>
      <label><input id="system-audio-toggle" type="checkbox"> <span id="system-audio-label"></span></label>
      <label><input id="readback-toggle" type="checkbox"> <span id="readback-label"></span></label>
      <label><input id="planner-hold-toggle" type="checkbox"> <span id="planner-hold-label"></span></label>
      <span class="spacer" style="flex:1 1 auto"></span>
      <button id="clear" type="button"></button>
      <button id="settings" type="button"></button>
    </div>
  </div>
</div>
<script>
(function () {
  var bridge = window.liveCapsule;
  if (!bridge) return;
  var state = null;
  var lastInputValue = null;
  var countdownTimer = 0;
  var confirmExpiresAt = 0;
  var lastEscapeAt = 0;
  function updateCountdown() {
    var node = el('confirm-countdown');
    if (!confirmExpiresAt) { text(node, ''); return; }
    var remain = Math.max(0, Math.ceil((confirmExpiresAt - Date.now()) / 1000));
    text(node, remain > 0 ? remain + 's' : '');
    if (remain <= 0 && countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
  }
  var labels = {
    zh: {
      placeholder: '说点什么，或输入指令…',
      mute: '打开麦克风', unmute: '静音麦克风',
      observe: '只看一眼', stop: '停止实时看屏',
      expand: '展开', collapse: '收起',
      allow: '允许', reject: '拒绝', confirmTitle: '敏感动作等待确认',
      realtime: '实时', fallback: '回退模式', none: '未启动',
      overlay: '叠加层', clear: '清空标注', settings: '设置',
      logTitle: '活动',
      contextPlaceholder: '会话上下文（保存后模型立刻遵循，并写入设置）',
      saveContext: '保存上下文',
      plannerHold: 'Planner Hold',
      systemAudio: '系统音频',
      readback: '朗读',
      inputLabel: '指令输入（回车发送，双击 Esc 急停）',
      capsuleLabel: '实时看屏胶囊',
      contextLabel: '会话上下文',
    },
    en: {
      placeholder: 'Say something or type a command…',
      mute: 'Unmute microphone', unmute: 'Mute microphone',
      observe: 'Observe once', stop: 'Stop live session',
      expand: 'Expand', collapse: 'Collapse',
      allow: 'Allow', reject: 'Reject', confirmTitle: 'Sensitive action needs confirmation',
      realtime: 'Realtime', fallback: 'Fallback', none: 'Idle',
      overlay: 'Overlay', clear: 'Clear annotations', settings: 'Settings',
      logTitle: 'Activity',
      contextPlaceholder: 'Session context (applies immediately and is saved to settings)',
      saveContext: 'Save context',
      plannerHold: 'Planner Hold',
      systemAudio: 'System audio',
      readback: 'Read aloud',
      inputLabel: 'Command input (Enter to send, double Esc to stop)',
      capsuleLabel: 'Live screen capsule',
      contextLabel: 'Session context',
    },
  };
  function el(id) { return document.getElementById(id); }
  function text(node, value) { node.textContent = value == null ? '' : String(value); }
  function render(next) {
    if (!next || typeof next !== 'object') return;
    state = next;
    var lang = next.locale === 'en' ? 'en' : 'zh';
    var L = labels[lang];
    document.documentElement.lang = lang;
    var capsule = el('capsule');
    capsule.setAttribute('aria-label', L.capsuleLabel);
    capsule.classList.toggle('expanded', !!next.expanded);
    el('dot').className = 'dot ' + (next.tone || 'gray');
    text(el('status'), next.statusText || '');
    var reply = el('reply');
    text(reply, next.reply || '');
    reply.style.display = next.reply ? 'block' : 'none';
    var input = el('input');
    input.placeholder = next.inputPlaceholder || L.placeholder;
    input.setAttribute('aria-label', L.inputLabel);
    input.disabled = !!next.inputDisabled;
    if (typeof next.inputValue === 'string' && next.inputValue !== lastInputValue) {
      lastInputValue = next.inputValue;
      if (document.activeElement !== input) input.value = next.inputValue;
    }
    el('mic').disabled = !next.micAvailable;
    el('mic').classList.toggle('on', !next.micMuted);
    el('mic').title = next.micMuted ? L.mute : L.unmute;
    el('mic').setAttribute('aria-label', next.micMuted ? L.mute : L.unmute);
    el('observe').title = L.observe;
    el('observe').setAttribute('aria-label', L.observe);
    el('stop').title = L.stop;
    el('stop').setAttribute('aria-label', L.stop);
    var expandLabel = next.expanded ? L.collapse : L.expand;
    el('expand').title = expandLabel;
    el('expand').setAttribute('aria-label', expandLabel);
    el('level').style.width = Math.max(0, Math.min(1, Number(next.micLevel) || 0)) * 100 + '%';
    var err = el('error');
    text(err, next.error || '');
    err.style.display = next.error ? 'block' : 'none';
    el('model').textContent = (next.mode === 'realtime' ? L.realtime : next.mode === 'fallback' ? L.fallback : L.none) + (next.model ? ' · ' + next.model : '');
    text(el('auth-note'), next.authNote || '');
    var pending = next.pendingConfirm;
    var card = el('confirm-card');
    if (pending) {
      card.style.display = 'flex';
      text(el('confirm-reason-text'), pending.reason || L.confirmTitle);
      var list = el('confirm-actions');
      list.innerHTML = '';
      var items = Array.isArray(next.pendingActions) ? next.pendingActions : [];
      for (var i = 0; i < items.length; i++) {
        var li = document.createElement('li');
        li.textContent = items[i];
        list.appendChild(li);
      }
      text(el('confirm'), L.allow);
      text(el('reject'), L.reject);
      confirmExpiresAt = typeof pending.expiresAt === 'number' ? pending.expiresAt : 0;
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
      updateCountdown();
      if (confirmExpiresAt) countdownTimer = setInterval(updateCountdown, 500);
    } else {
      card.style.display = 'none';
      confirmExpiresAt = 0;
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
      text(el('confirm-countdown'), '');
    }
    var contextInput = el('context-input');
    contextInput.placeholder = L.contextPlaceholder;
    contextInput.setAttribute('aria-label', L.contextLabel);
    if (document.activeElement !== contextInput && typeof next.context === 'string' && contextInput.value !== next.context) {
      contextInput.value = next.context;
    }
    text(el('context-save'), L.saveContext);
    text(el('log-title'), L.logTitle);
    el('log').setAttribute('aria-label', L.logTitle);
    var log = el('log');
    log.innerHTML = '';
    var rows = Array.isArray(next.log) ? next.log.slice(-30) : [];
    for (var j = 0; j < rows.length; j++) {
      var row = document.createElement('div');
      row.className = 'log-row';
      var role = document.createElement('span');
      role.className = 'log-role ' + (rows[j].role || 'system');
      role.textContent = rows[j].roleLabel || rows[j].role || '';
      var msg = document.createElement('span');
      msg.className = 'log-text';
      msg.textContent = rows[j].text || '';
      row.appendChild(role);
      row.appendChild(msg);
      log.appendChild(row);
    }
    log.scrollTop = log.scrollHeight;
    el('overlay-toggle').checked = !!next.overlayOn;
    text(el('overlay-label'), L.overlay);
    el('system-audio-toggle').checked = !!next.systemAudio;
    text(el('system-audio-label'), L.systemAudio);
    el('readback-toggle').checked = !!next.readback;
    text(el('readback-label'), L.readback);
    el('planner-hold-toggle').checked = !!next.plannerHold;
    text(el('planner-hold-label'), L.plannerHold);
    text(el('clear'), L.clear);
    text(el('settings'), L.settings);
  }
  function send(action, text) {
    if (text === undefined) bridge.action(action);
    else bridge.action(action, { text: text });
  }
  el('input').addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!state || state.inputDisabled) return;
      var value = el('input').value.trim();
      if (value === '') return;
      el('input').value = '';
      send('submit', value);
    }
    if (event.key === 'Escape' && state && state.pendingConfirm) {
      send('reject');
    }
  });
  document.addEventListener('keydown', function (event) {
    var pending = !!(state && state.pendingConfirm);
    if (event.key === 'Escape' && !pending) {
      var now = Date.now();
      if (now - lastEscapeAt <= 700) {
        lastEscapeAt = 0;
        send('stop');
        return;
      }
      lastEscapeAt = now;
      return;
    }
    if (!pending) return;
    var tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (event.key === 'y' || event.key === 'Y') {
      event.preventDefault();
      send('confirm');
    } else if (event.key === 'n' || event.key === 'N' || event.key === 'Escape') {
      event.preventDefault();
      send('reject');
    }
  });
  el('mic').addEventListener('click', function () { send('mic-toggle'); });
  el('observe').addEventListener('click', function () { send('observe'); });
  el('stop').addEventListener('click', function () { send('stop'); });
  el('expand').addEventListener('click', function () {
    send(state && state.expanded ? 'collapse' : 'expand');
  });
  el('confirm').addEventListener('click', function () { send('confirm'); });
  el('reject').addEventListener('click', function () { send('reject'); });
  el('overlay-toggle').addEventListener('change', function () { send('overlay-toggle'); });
  el('system-audio-toggle').addEventListener('change', function () { send('system-audio-toggle'); });
  el('readback-toggle').addEventListener('change', function () { send('readback-toggle'); });
  el('planner-hold-toggle').addEventListener('change', function () { send('planner-hold'); });
  el('clear').addEventListener('click', function () { send('clear'); });
  el('settings').addEventListener('click', function () { send('settings'); });
  el('context-save').addEventListener('click', function () {
    send('context', el('context-input').value);
  });
  bridge.onState(render);
  bridge.ready();
})();
</script>
</body></html>`
}

function ensureIpc(): void {
  if (ipcRegistered) return
  ipcRegistered = true
  ipcMain.on('live-capsule-ready', (event: IpcMainEvent) => {
    if (capsuleWindow === null || event.sender !== capsuleWindow.webContents) return
    if (pendingState !== null) {
      sendStateToCapsule(pendingState)
      pendingState = null
    } else if (currentState !== null) {
      sendStateToCapsule(currentState)
    }
  })
  ipcMain.on('live-capsule-action', (event: IpcMainEvent, raw: unknown) => {
    if (capsuleWindow === null || capsuleWindow.isDestroyed() || event.sender !== capsuleWindow.webContents) return
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const record = raw as Record<string, unknown>
    const action = typeof record['action'] === 'string' ? record['action'] : ''
    if (!CAPSULE_ACTIONS.has(action)) return
    const payload: Record<string, unknown> = { action }
    if (typeof record['text'] === 'string') payload['text'] = record['text'].slice(0, action === 'context' ? 8000 : 20_000)
    targetWindow?.webContents.send('dsc:live-capsule-action', payload)
  })
}

function sendStateToCapsule(state: unknown): void {
  const win = capsuleWindow
  if (win === null || win.isDestroyed()) return
  try {
    win.webContents.send('live-capsule-state', state)
  } catch {
    // 窗口正在销毁，忽略
  }
}

function resizeForState(state: Record<string, unknown>): void {
  const win = capsuleWindow
  if (win === null || win.isDestroyed()) return
  const nextExpanded = state['expanded'] === true
  if (nextExpanded !== expanded) {
    const bounds = win.getBounds()
    expanded = nextExpanded
    const nextHeight = windowHeight()
    const rect = clampRect(bounds.x, bounds.y, CAPSULE_WIDTH, nextHeight)
    // 展开时向下长；收起时如果底部超出工作区，向上顶一点
    win.setBounds(rect)
    saveState({ expanded })
  }
}

function capsuleStateView(): LiveCapsuleWindowState {
  const win = capsuleWindow
  const shown = win !== null && !win.isDestroyed() && win.isVisible()
  return {
    shown,
    bounds: win !== null && !win.isDestroyed() ? win.getBounds() : null,
    excludedFromCapture: excluded,
    ...(excludeError === undefined ? {} : { excludeError }),
  }
}

/** 显示胶囊（已显示则只更新置顶/状态）。 */
export function showLiveCapsule(target: BrowserWindow | null): LiveCapsuleWindowState {
  ensureIpc()
  targetWindow = target
  const saved = readSaved()
  if (capsuleWindow !== null && !capsuleWindow.isDestroyed()) {
    capsuleWindow.showInactive()
    return capsuleStateView()
  }
  expanded = saved.expanded === true
  const height = windowHeight()
  const rect = initialRect(height)
  const win = new BrowserWindow({
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    focusable: true,
    backgroundColor: '#00000000',
    title: 'Pneuma Live Capsule',
    webPreferences: {
      preload: join(__dirname, '../preload/live-capsule.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      devTools: false,
    },
  })
  capsuleWindow = win
  excluded = false
  excludeError = undefined
  win.setAlwaysOnTop(true, 'screen-saver')
  void excludeWindowFromCapture(win)
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  } catch {
    // 仅部分平台支持
  }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })
  const applyExclude = (): void => {
    const result = excludeWindowFromCapture(win)
    excluded = result.excluded
    excludeError = result.error
  }
  win.once('ready-to-show', () => {
    applyExclude()
    win.showInactive()
  })
  win.on('moved', () => {
    if (win.isDestroyed()) return
    const bounds = win.getBounds()
    saveState({ x: bounds.x, y: bounds.y })
  })
  win.on('closed', () => {
    const wasLive = capsuleWindow === win
    if (wasLive) {
      capsuleWindow = null
      excluded = false
      excludeError = undefined
      pendingState = null
      loading = false
      // 用户从外部关掉胶囊（如 Alt+F4）：通知渲染层收尾，别让会话在无胶囊时继续跑。
      if (targetWindow !== null && !targetWindow.isDestroyed()) {
        try {
          targetWindow.webContents.send('dsc:live-capsule-closed', { at: Date.now() })
        } catch {
          // 主窗口正在销毁，忽略
        }
      }
    }
  })
  win.webContents.once('did-finish-load', () => {
    loading = false
    if (pendingState !== null) {
      sendStateToCapsule(pendingState)
      pendingState = null
    } else if (currentState !== null) {
      sendStateToCapsule(currentState)
    }
  })
  loading = true
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(capsuleHtml())}`)
  return capsuleStateView()
}

/** 更新胶囊状态（界面已翻译好的文案/日志/确认卡）；窗口不存在时只记状态。 */
export function updateLiveCapsule(state: unknown): LiveCapsuleWindowState {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('胶囊状态必须是对象')
  }
  currentState = state as Record<string, unknown>
  resizeForState(currentState)
  if (capsuleWindow === null || capsuleWindow.isDestroyed()) return capsuleStateView()
  if (loading) {
    pendingState = state
  } else {
    sendStateToCapsule(state)
  }
  return capsuleStateView()
}

/** 隐藏并销毁胶囊窗口。 */
export function hideLiveCapsule(): LiveCapsuleWindowState {
  const win = capsuleWindow
  capsuleWindow = null
  loading = false
  pendingState = null
  excluded = false
  excludeError = undefined
  if (win !== null && !win.isDestroyed()) win.destroy()
  return capsuleStateView()
}

/** 退出/主窗口关闭时收干净。 */
export function disposeLiveCapsule(): void {
  capsuleWindow?.destroy()
  capsuleWindow = null
  targetWindow = null
  currentState = null
  pendingState = null
  loading = false
  excluded = false
  excludeError = undefined
}
