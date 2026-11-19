$snapBase = '\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy3\Users\waq'
$live = 'C:\Users\waq'
$out = 'D:\dsc\.tmp-restore'
$log = Join-Path $out 'copy2.log'
if (Test-Path $log) { Remove-Item $log -Force }

$items = @(Get-Content -LiteralPath (Join-Path $out 'missing-top.txt') | Where-Object { $_.Trim().Length -gt 0 } | ForEach-Object { $_.Trim() })
"items to copy: $($items.Count)" | Tee-Object -FilePath $log

$sw = [System.Diagnostics.Stopwatch]::StartNew()

$items | ForEach-Object -Parallel {
  $rel = $_
  $src = $using:snapBase + '\' + $rel
  $dst = $using:live + '\' + $rel
  if (Test-Path -LiteralPath $dst) { return "SKIP  $rel" }
  $files = 0
  $errs = 0
  $stack = New-Object System.Collections.Stack
  $stack.Push('')
  try { [void][System.IO.Directory]::CreateDirectory($dst) } catch { return "FAIL  $rel  mkdir " + $_.Exception.Message }
  while ($stack.Count -gt 0) {
    $r = $stack.Pop()
    $sd = if ($r -eq '') { $src } else { $src + '\' + $r }
    $entries = $null
    try { $entries = [System.IO.Directory]::GetFileSystemEntries($sd) } catch { $errs++; continue }
    foreach ($f in $entries) {
      $name = [System.IO.Path]::GetFileName($f)
      $nr = if ($r -eq '') { $name } else { $r + '\' + $name }
      $td = $dst + '\' + $nr
      $attrs = 0
      try { $attrs = [System.IO.File]::GetAttributes($f) } catch { $errs++; continue }
      if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
        if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
          try { [void][System.IO.Directory]::CreateDirectory($td) } catch { $errs++ }
          $stack.Push($nr)
        }
      } else {
        try { [System.IO.File]::Copy($f, $td, $false); $files++ } catch { $errs++ }
      }
    }
  }
  return "DONE  $rel  files=$files errs=$errs"
} -ThrottleLimit 8 | Tee-Object -FilePath $log -Append

$sw.Stop()
("TOTAL: " + [math]::Round($sw.Elapsed.TotalMinutes, 1) + " min") | Tee-Object -FilePath $log -Append

$still = 0
foreach ($p in [System.IO.Directory]::GetFileSystemEntries($snapBase)) {
  $n = [System.IO.Path]::GetFileName($p)
  if (-not (Test-Path -LiteralPath ($live + '\' + $n))) { $still++; ("STILL MISSING: " + $n) | Tee-Object -FilePath $log -Append }
}
("still missing top-level: " + $still) | Tee-Object -FilePath $log -Append
