# 自检：工作树管理弹窗 + 输入区两颗新钮（工作树 chip / 麦克风）。
#
# 三档：
#   composer    点开一条工作树会话，量输入区两颗钮在不在、什么状态、落在哪
#   panel       分组右键 →「工作树…」，量弹窗里的两行内容与版式（深色）
#   panel-light 同上，切浅色主题看对比度
#
# 种子先跑：node desktop/shots/_wt-manage-seed.mjs
param([ValidateSet('composer', 'composer-checked', 'panel', 'panel-light')][string]$Case = 'panel')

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
$env:DSC_DESKTOP_SHOT = Join-Path $shots "wt-manage-$Case.png"
$env:DSC_DESKTOP_SHOT_DELAY = '18000'
$env:DSC_DESKTOP_SHOT_EVAL_LEAD = '14000'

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
  document.documentElement.style.setProperty('--dsc-dur', '0ms')
  if (CASE === 'panel-light') document.documentElement.dataset.theme = 'light'

  // 等侧栏把 4 条都画出来（1 条当前空会话 + 3 条种子）：
  // 只等「> 0」会撞上先渲染出来的那条空会话，种子那三条还在路上。
  const waitFor = async (fn, tries = 140, step = 150) => {
    for (let i = 0; i < tries; i += 1) {
      if (fn()) return true
      await sleep(step)
    }
    return false
  }
  await waitFor(() => all('.sess-item').length >= 4, 40)
  const sessions = all('.sess-item')
  const groupsSeen = all('.group-row').map((g) => text(g).replace(/\s+/g, ' ').slice(0, 40))
  const rowTexts = sessions.map((r) => text(r).replace(/\s+/g, ' ').slice(0, 40))

  if (CASE === 'composer' || CASE === 'composer-checked') {
    const row = sessions.find((r) => text(r).includes('在这棵工作树里干活')) || sessions[0]
    if (row === undefined) return { fail: 'no-session', count: sessions.length }
    row.click()
    await sleep(2500)
    // 勾选态：点一下再量（方框里该出现勾、aria-pressed 变 true）。
    if (CASE === 'composer-checked') {
      const before = document.querySelector('.worktree-check')
      if (before !== null) before.click()
      await sleep(500)
    }
    const chip = document.querySelector('.worktree-check')
    const chipLabel = document.querySelector('.worktree-check-name')
    const chipBox = document.querySelector('.worktree-check-box')
    const mic = document.querySelector('.voice-btn')
    const bar = document.querySelector('.bar-right')
    return {
      case: CASE,
      sessions: sessions.length,
      groupsSeen,
      rowTexts,
      chip: { present: chip !== null, label: text(chipLabel), boxTicked: chipBox !== null && chipBox.children.length > 0, pressed: chip === null ? null : chip.getAttribute('aria-pressed'), rect: rectOf(chip) },
      mic: { present: mic !== null, rect: rectOf(mic), disabled: mic === null ? null : mic.disabled },
      barRight: rectOf(bar),
      viewport: { w: innerWidth, h: innerHeight },
      theme: document.documentElement.dataset.theme,
    }
  }

  // 2) 分组右键 → 工作树…
  const groups = all('.group-row')
  for (let i = 0; i < 60 && all('.group-row').length === 0; i += 1) await sleep(150)
  const groupList = all('.group-row')
  const group = groupList.find((g) => text(g).includes('repo')) || groupList[0]
  if (group === undefined) return { fail: 'no-group', sessions: sessions.length, groups: groupList.length }
  const more = group.querySelector('.row-actions button')
  if (more === null) return { fail: 'no-more-button', groupHtml: group.outerHTML.slice(0, 400) }
  more.click()
  await sleep(300)
  const labels = all('.row-menu .menu-item').map(text)
  const entry = all('.row-menu .menu-item').find((b) => text(b).includes('工作树'))
  if (entry === undefined) return { fail: 'no-entry', labels }
  entry.click()
  for (let i = 0; i < 80 && document.querySelector('.worktree-picker') === null; i += 1) await sleep(150)
  await sleep(1200)
  const picker = document.querySelector('.worktree-picker')
  if (picker === null) return { fail: 'no-picker', labels }
  const rect = picker.getBoundingClientRect()
  const metas = all('.worktree-meta').map((e) => ({
    text: text(e),
    clipped: e.scrollWidth > e.clientWidth + 1,
  }))
  return {
    case: CASE,
    ok: true,
    labels,
    rows: all('.worktree-row').map((r) => text(r)),
    metas,
    note: text(picker.querySelector('.fork-note')),
    repoLine: text(picker.querySelector('.worktree-repo')),
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    viewport: { w: innerWidth, h: innerHeight },
    overflow: { right: rect.right > innerWidth + 1, bottom: rect.bottom > innerHeight + 1 },
    theme: document.documentElement.dataset.theme,
    backdrop: document.querySelector('.menu-backdrop') !== null,
    hasOpenButton: all('.worktree-row .worktree-act').some((b) => text(b).length > 0),
  }
})()
'@
$env:DSC_DESKTOP_SHOT_EVAL = $env:DSC_DESKTOP_SHOT_EVAL.Replace('__CASE__', $Case)

$log = Join-Path $shots "wt-manage-$Case.log"
$entry = Join-Path $shots '..\out\main\index.js'
# 这个会话环境预设了 ELECTRON_RUN_AS_NODE=1（DSH 自己用它跑 node），不清掉的话
# electron.exe 会以纯 Node 模式启动，`require('electron')` 拿到的是包路径字符串。
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
# 工作树里 `pnpm install` 没把 Electron 二进制下下来（本机取不到），已在
# `.pnpm/electron@44.10.0/node_modules/electron/` 下把主仓库那份 dist 挂成目录联接。
$exe = Join-Path $shots '..\node_modules\electron\dist\electron.exe'
# GUI 进程经管道调用不会等它跑完（stdout 一断管道就关），所以显式 -Wait 并重定向。
$errLog = Join-Path $shots "wt-manage-$Case.err.log"
$proc = Start-Process -FilePath $exe -ArgumentList @('--no-sandbox', '--disable-gpu', $entry) -NoNewWindow -Wait -PassThru -RedirectStandardOutput $log -RedirectStandardError $errLog
Select-String -Path $log -Pattern '预跑脚本' | ForEach-Object { $_.Line }
