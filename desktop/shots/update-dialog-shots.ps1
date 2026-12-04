# 自检：更新弹窗（设置 → 关于 →「检查更新」）。
#
# 假更新源是 `_update-fake-server.mjs`：slow 模式约 6 秒下完 3MB 安装器（拍得到进度条），
# error 模式安装器直接 500（拍得到「下载失败 + 重试」）。
#
# 每个用例一份独立 userData / DSC_HOME：上一轮下好的安装包留在盘上时，
# 下一次检查会直接报「已下载」，available 就拍不到了。
#
# 用例：
#   available   点「检查更新」→ 弹窗画「发现新版本 + 立即更新」
#   downloading 再点「立即更新」→ 弹窗画进度条与百分比
#   ready       等下载完 → 弹窗画「立即退出并安装 / 稍后安装」
#   fail        安装器 500 → 弹窗画失败原因与「重试」
#   latest      更新源报同版本 → 弹窗画「已是最新版本 + 当前版本」
#   noasset     发布资产里没有安装器 → 弹窗给「打开发布页」这条出路
#   sidebar     侧栏那颗「更新」按钮点开的是同一张弹窗
param([ValidateSet('available', 'downloading', 'ready', 'fail', 'latest', 'noasset', 'sidebar')][string]$Case = 'available')

$ErrorActionPreference = 'Stop'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
# 用脚本自己的位置：换检出目录 / 挪工作树都不用改这一行。
$shots = $PSScriptRoot
$root = Join-Path $shots '..'
$electron = Join-Path $root 'node_modules\.bin\electron.cmd'
$home2 = Join-Path $shots "update-home-$Case"
$udata = Join-Path $shots "update-udata-$Case"
$port = if ($Case -eq 'fail') { 7312 } else { 7311 }
$serverMode = if ($Case -eq 'fail') { 'error' } elseif ($Case -eq 'latest') { 'latest' } elseif ($Case -eq 'noasset') { 'noasset' } else { 'slow' }

Remove-Item -Recurse -Force $udata -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $home2 -ErrorAction SilentlyContinue

$env:DSC_DESKTOP_USER_DATA = $udata
$env:USERPROFILE = $home2
$env:DSC_HOME = Join-Path $home2 '.dsc'
$env:DSC_UPDATE_CHECK_URL = "http://127.0.0.1:$port/releases/latest"
$env:DSC_DESKTOP_SHOT_TOPMOST = '1'
$env:DSC_DESKTOP_SHOT = Join-Path $shots "update-$Case.png"

# 打开设置到「关于」：壳不认 URL 上的 settings= 参数，用侧栏同一个事件开面板。
$openSettings = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'about' } }));
  for (let i = 0; i < 90 && !find('检查更新'); i += 1) await sleep(100);
  if (!find('检查更新')) return 'no-check-button';
  find('检查更新').click();
  for (let i = 0; i < 90 && !find('立即更新'); i += 1) await sleep(100);
  return find('立即更新') ? 'available' : 'no-dialog';
})()
'@

$clickDownload = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'about' } }));
  for (let i = 0; i < 90 && !find('检查更新'); i += 1) await sleep(100);
  if (!find('检查更新')) return 'no-check-button';
  find('检查更新').click();
  for (let i = 0; i < 90 && !find('立即更新'); i += 1) await sleep(100);
  if (!find('立即更新')) return 'no-dialog';
  find('立即更新').click();
  return 'downloading';
})()
'@

$waitReady = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'about' } }));
  for (let i = 0; i < 90 && !find('检查更新'); i += 1) await sleep(100);
  if (!find('检查更新')) return 'no-check-button';
  find('检查更新').click();
  for (let i = 0; i < 90 && !find('立即更新'); i += 1) await sleep(100);
  if (!find('立即更新')) return 'no-dialog';
  find('立即更新').click();
  for (let i = 0; i < 200 && !find('立即退出并安装'); i += 1) await sleep(100);
  return find('立即退出并安装') ? 'ready' : 'not-ready';
})()
'@

$waitFail = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'about' } }));
  for (let i = 0; i < 90 && !find('检查更新'); i += 1) await sleep(100);
  if (!find('检查更新')) return 'no-check-button';
  find('检查更新').click();
  for (let i = 0; i < 90 && !find('立即更新'); i += 1) await sleep(100);
  if (!find('立即更新')) return 'no-dialog';
  find('立即更新').click();
  for (let i = 0; i < 90 && !find('重试'); i += 1) await sleep(100);
  return find('重试') ? 'failed' : 'not-failed';
})()
'@

# 挑不出安装器：等弹窗出来就返回（没有「立即更新」可等）。
$waitDialog = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  window.dispatchEvent(new CustomEvent('shell.settings.open', { detail: { section: 'about' } }));
  for (let i = 0; i < 90 && !find('检查更新'); i += 1) await sleep(100);
  if (!find('检查更新')) return 'no-check-button';
  find('检查更新').click();
  for (let i = 0; i < 90 && !document.querySelector('.update-card'); i += 1) await sleep(100);
  return document.querySelector('.update-card') ? 'dialog' : 'no-dialog';
})()
'@

# 侧栏入口：不打开设置，等排期检查（启动后 8 秒）把「更新」按钮画出来再点它。
$openSidebar = @'
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const find = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
  for (let i = 0; i < 200 && !find('更新'); i += 1) await sleep(100);
  if (!find('更新')) return 'no-update-btn';
  find('更新').click();
  for (let i = 0; i < 60 && !document.querySelector('.update-card'); i += 1) await sleep(100);
  return document.querySelector('.update-card') ? 'sidebar-dialog' : 'no-dialog';
})()
'@

switch ($Case) {
  'available' {
    $env:DSC_DESKTOP_SHOT_DELAY = '11000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '4000'
    $env:DSC_DESKTOP_SHOT_EVAL = $openSettings
  }
  'downloading' {
    $env:DSC_DESKTOP_SHOT_DELAY = '12000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '3500'
    $env:DSC_DESKTOP_SHOT_EVAL = $clickDownload
  }
  'ready' {
    $env:DSC_DESKTOP_SHOT_DELAY = '20000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '13000'
    $env:DSC_DESKTOP_SHOT_EVAL = $waitReady
  }
  'fail' {
    $env:DSC_DESKTOP_SHOT_DELAY = '12000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '3500'
    $env:DSC_DESKTOP_SHOT_EVAL = $waitFail
  }
  'latest' {
    $env:DSC_DESKTOP_SHOT_DELAY = '11000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '4000'
    $env:DSC_DESKTOP_SHOT_EVAL = $waitDialog
  }
  'noasset' {
    $env:DSC_DESKTOP_SHOT_DELAY = '11000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '4000'
    $env:DSC_DESKTOP_SHOT_EVAL = $waitDialog
  }
  'sidebar' {
    $env:DSC_DESKTOP_SHOT_DELAY = '18000'
    $env:DSC_DESKTOP_SHOT_EVAL_LEAD = '9000'
    $env:DSC_DESKTOP_SHOT_EVAL = $openSidebar
  }
}

$log = Join-Path $shots "update-$Case.log"
$server = Start-Process node -ArgumentList @((Join-Path $shots '_update-fake-server.mjs'), $port, $serverMode) -PassThru -NoNewWindow
try {
  # `--no-sandbox`：本机自检会话里 Chromium 沙箱起不来（直接 0x80000003 退出），
  # 截图走查只要渲染正确，不要沙箱；打包版与应用本身不带这个开关。
  & $electron --no-sandbox (Join-Path $root 'out\main\index.js') *>&1 | Out-File -FilePath $log -Encoding utf8
} finally {
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}

Select-String -Path $log -Pattern '预跑脚本' | ForEach-Object { $_.Line }
