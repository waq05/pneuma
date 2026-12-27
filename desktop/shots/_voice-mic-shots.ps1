# 自检：设置 →「语音输入」那一页（麦克风设备行、模型、语言、单次上限）。
#
# 三档：
#   section        深色主题，并展开设备下拉（看选项从哪来）
#   section-closed 深色主题，下拉收起（看四个控件与「试一下」按钮的版式）
#   section-light  浅色主题，看同一页的对比度
#
# 种子先跑：node desktop/shots/_wt-manage-seed.mjs（复用它的隔离 HOME 与 voice 段）
param([ValidateSet('section', 'section-closed', 'section-light', 'test')][string]$Case = 'section')

$ErrorActionPreference = 'Stop'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

$shots = $PSScriptRoot
$root = Join-Path $env:TEMP 'dsc-wt-shot'
if (-not (Test-Path (Join-Path $root 'seed.json'))) {
  throw "种子还没跑：node desktop/shots/_wt-manage-seed.mjs"
}
$home2 = Join-Path $root 'home'

$env:DSC_DESKTOP_USER_DATA = Join-Path $root 'udata'
$env:USERPROFILE = $home2
$env:DSC_HOME = Join-Path $home2 '.dsc'
$env:WT_FAKE_KEY = 'selfcheck'
$env:DSC_DESKTOP_SHOT_TOPMOST = '1'
$env:DSC_DESKTOP_SHOT = Join-Path $shots "voice-mic-$Case.png"
$env:DSC_DESKTOP_SHOT_DELAY = '21000'
$env:DSC_DESKTOP_SHOT_EVAL_LEAD = '13000'

$env:DSC_DESKTOP_SHOT_EVAL = @'
(async () => {
  const CASE = '__CASE__'
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const all = (sel) => Array.from(document.querySelectorAll(sel))
  const text = (el) => ((el === null || el === undefined) ? '' : el.textContent || '').trim()
  const rectOf = (el) => {
    if (el === null || el === undefined) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
  }
  const waitFor = async (fn, tries = 140, step = 150) => {
    for (let i = 0; i < tries; i += 1) {
      if (fn()) return true
      await sleep(step)
    }
    return false
  }
  document.documentElement.style.setProperty('--dsc-dur', '0ms')
  if (CASE === 'section-light') document.documentElement.dataset.theme = 'light'

  // 1) 开设置面板（侧栏那颗齿轮走的就是这条事件）
  window.dispatchEvent(new CustomEvent('shell.settings.open'))
  const opened = await waitFor(() => document.querySelector('.settings-nav') !== null)
  if (!opened) return { fail: 'no-settings-panel', body: document.body.textContent.slice(0, 200) }

  // 2) 点「语音输入」
  const navs = all('.settings-nav-item').map(text)
  const item = all('.settings-nav-item').find((b) => text(b).includes('语音输入'))
  if (item === undefined) return { fail: 'no-voice-nav', navs }
  item.click()
  const listed = await waitFor(() => all('.settings-body .setting-row').length >= 3)
  await sleep(1200)

  // 3) 只在 section 档展开设备下拉（截图里要看得见选项）；另外两档保持收起。
  const trigger = document.querySelector('.settings-body .setting-select')
  if (CASE === 'section' && trigger !== null) {
    trigger.click()
    await sleep(700)
  }
  // 4) test 档：点「试一下」，等它采完 1.5 秒，读底部那条回执
  if (CASE === 'test') {
    const testButton = all('.settings-body button').find((b) => text(b) === '试一下')
    if (testButton === undefined) return { fail: 'no-test-button', buttons: all('.settings-body button').map(text) }
    testButton.click()
    await sleep(5000)
    const note = document.querySelector('.settings-note')
    return {
      case: CASE,
      note: text(note),
      noteError: note !== null && note.classList.contains('error'),
      theme: document.documentElement.dataset.theme,
    }
  }
  const rows = all('.settings-body .setting-row').map((r) => ({
    text: text(r).replace(/\s+/g, ' ').slice(0, 80),
    rect: rectOf(r),
    textCol: text(r.querySelector('.setting-text')).replace(/\s+/g, ' '),
    controlCol: text(r.querySelector('.setting-control')).replace(/\s+/g, ' '),
    control: rectOf(r.querySelector('.setting-control')),
    controlVisible: (() => {
      const control = r.querySelector('.setting-control')
      if (control === null) return null
      const box = control.getBoundingClientRect()
      const style = getComputedStyle(control)
      return { w: Math.round(box.width), h: Math.round(box.height), display: style.display, visible: box.width > 0 && box.height > 0 }
    })(),
  }))
  const options = all('.select-opt').map((o) => text(o).replace(/\s+/g, ' '))
  const buttons = all('.settings-body button').map(text).filter((t) => t !== '')
  const page = document.querySelector('.settings-body')
  return {
    case: CASE,
    ok: listed,
    navs,
    rows,
    options,
    buttons,
    hasDeviceRow: rows.some((r) => r.text.includes('麦克风')),
    hasTestButton: buttons.includes('试一下'),
    allowVisible: buttons.includes('允许并列出设备'),
    pageRect: rectOf(page),
    viewport: { w: innerWidth, h: innerHeight },
    overflow: page === null ? null : page.scrollHeight > page.clientHeight + 2,
    theme: document.documentElement.dataset.theme,
  }
})()
'@
$env:DSC_DESKTOP_SHOT_EVAL = $env:DSC_DESKTOP_SHOT_EVAL.Replace('__CASE__', $Case)

$log = Join-Path $shots "voice-mic-$Case.log"
$entry = Join-Path $shots '..\out\main\index.js'
# 这个会话环境预设了 ELECTRON_RUN_AS_NODE=1（DSH 自己用它跑 node），不清掉的话
# electron.exe 会以纯 Node 模式启动，`require('electron')` 拿到的是包路径字符串。
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
# 工作树里 `pnpm install` 没把 Electron 二进制下下来（本机取不到），已在
# `.pnpm/electron@44.10.0/node_modules/electron/` 下把主仓库那份 dist 挂成目录联接。
$exe = Join-Path $shots '..\node_modules\electron\dist\electron.exe'
# GUI 进程经管道调用不会等它跑完（stdout 一断管道就关），所以显式 -Wait 并重定向。
$errLog = Join-Path $shots "voice-mic-$Case.err.log"
$proc = Start-Process -FilePath $exe -ArgumentList @('--no-sandbox', '--disable-gpu', $entry) -NoNewWindow -Wait -PassThru -RedirectStandardOutput $log -RedirectStandardError $errLog
Select-String -Path $log -Pattern '预跑脚本' | ForEach-Object { $_.Line }
