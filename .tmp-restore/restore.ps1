$snapBase = '\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy3\Users\waq'
$live = 'C:\Users\waq'
$out = 'D:\dsc\.tmp-restore'
$listPath = Join-Path $out 'missing-top.txt'
$log = Join-Path $out 'restore.log'
if (Test-Path $log) { Remove-Item $log -Force }
function W($s) { Add-Content -LiteralPath $log -Value ([string]$s) -Encoding UTF8 }

W ("=== restore at " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " ===")

if (-not (Test-Path $listPath)) { W "MISSING LIST: $listPath"; return }
$items = @(Get-Content -LiteralPath $listPath | Where-Object { $_.Trim().Length -gt 0 } | ForEach-Object { $_.Trim() })
W ("items to restore: " + $items.Count)

# ---- pick copy mode ----
$probeDst = Join-Path $out '_probe_dst'
$firstSrc = $snapBase + '\' + $items[0]
$probe = & robocopy $firstSrc $probeDst /L /E /NFL /NDL /NJH /NJS 2>&1
$prc = $LASTEXITCODE
$mode = if ($prc -lt 8) { 'robocopy' } else { 'dotnet' }
W ("=== copy mode = " + $mode + " (robocopy probe rc=" + $prc + ") ===")

function Copy-TreeDotNet([string]$src, [string]$dst) {
  $files = 0
  $errors = 0
  $stack = New-Object System.Collections.Stack
  $stack.Push('')
  [void][System.IO.Directory]::CreateDirectory($dst)
  while ($stack.Count -gt 0) {
    $rel = $stack.Pop()
    $sd = if ($rel -eq '') { $src } else { $src + '\' + $rel }
    try { $di = New-Object System.IO.DirectoryInfo $sd; $entries = $di.GetFileSystemInfos() } catch { $errors++; continue }
    foreach ($e in $entries) {
      $isDir = (($e.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)
      $r = if ($rel -eq '') { $e.Name } else { $rel + '\' + $e.Name }
      $target = $dst + '\' + $r
      if ($isDir) {
        if ((($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)) {
          try { [void][System.IO.Directory]::CreateDirectory($target) } catch { $errors++ }
          $stack.Push($r)
        }
      } else {
        try { [System.IO.File]::Copy($e.FullName, $target, $false); $files++ } catch { $errors++ }
      }
    }
  }
  return ($files.ToString() + " files, " + $errors.ToString() + " errors")
}

# ---- copy ----
W "=== copy ==="
$swAll = [System.Diagnostics.Stopwatch]::StartNew()
$fail = 0
$done = 0
foreach ($rel in $items) {
  $src = $snapBase + '\' + $rel
  $dst = Join-Path $live $rel
  if (Test-Path -LiteralPath $dst) { W ("  SKIP (exists): " + $rel); continue }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if ($mode -eq 'robocopy') {
    $o = & robocopy $src $dst /E /MT:32 /R:1 /W:1 /XJ /NFL /NDL /NP /NJH /NJS 2>&1
    $rc = $LASTEXITCODE
    $sw.Stop()
    if ($rc -ge 8) { $fail++ }
    W ("  " + $rel + "`trc=" + $rc + "`t" + [math]::Round($sw.Elapsed.TotalSeconds, 1) + "s")
  } else {
    $res = Copy-TreeDotNet $src $dst
    $sw.Stop()
    W ("  " + $rel + "`t" + $res + "`t" + [math]::Round($sw.Elapsed.TotalSeconds, 1) + "s")
  }
  $done++
}
$swAll.Stop()
W ("COPY TIME: " + [math]::Round($swAll.Elapsed.TotalMinutes, 1) + " min, items done: " + $done + ", failures: " + $fail)

# ---- verify ----
W ""
W "=== verify ==="
$still = 0
foreach ($p in [System.IO.Directory]::GetFileSystemEntries($snapBase)) {
  $name = [System.IO.Path]::GetFileName($p)
  if (-not (Test-Path -LiteralPath (Join-Path $live $name))) { $still++; W ("  STILL MISSING: " + $name) }
}
W ("still missing top-level: " + $still)
W "DONE"
