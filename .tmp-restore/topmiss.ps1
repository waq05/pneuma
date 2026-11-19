$snap = '\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy3'
$live = 'C:\Users\waq'
$out = 'D:\dsc\.tmp-restore'
$log = Join-Path $out 'topmiss.log'
if (Test-Path $log) { Remove-Item $log -Force }
function W($s) { Add-Content -LiteralPath $log -Value ([string]$s) -Encoding UTF8 }

W ("=== topmiss at " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " ===")

$snapDir = $snap + '\Users\waq'
$snapSet = @{}
foreach ($p in [System.IO.Directory]::GetFileSystemEntries($snapDir)) {
  $name = [System.IO.Path]::GetFileName($p)
  $attrs = [System.IO.File]::GetAttributes($p)
  $isDir = (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0)
  $isRep = (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
  $snapSet[$name] = @{ dir = $isDir; rep = $isRep }
}
W ("snapshot top-level entries: " + $snapSet.Count)

$liveSet = @{}
foreach ($p in [System.IO.Directory]::GetFileSystemEntries($live)) {
  $liveSet[[System.IO.Path]::GetFileName($p)] = $true
}
W ("live top-level entries: " + $liveSet.Count)

$missing = @()
foreach ($k in $snapSet.Keys) {
  if (-not $liveSet.ContainsKey($k)) { $missing += $k }
}
$missing = $missing | Sort-Object

$listPath = Join-Path $out 'missing-top.txt'
$lines = New-Object System.Collections.Generic.List[string]
foreach ($m in $missing) {
  $meta = $snapSet[$m]
  $type = if ($meta.dir) { 'DIR ' } else { 'FILE' }
  $junk = if ($meta.rep) { ' [reparse-skip]' } else { '' }
  $p = $snapDir + '\' + $m
  $t = '?'
  try {
    if ($meta.dir) { $t = (New-Object System.IO.DirectoryInfo $p).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') }
    else { $t = (New-Object System.IO.FileInfo $p).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') }
  } catch { }
  W ("  " + $type + "  " + $t + "  " + $m + $junk)
  if (-not $meta.rep) { $lines.Add($m) }
}

[System.IO.File]::WriteAllLines($listPath, $lines, (New-Object System.Text.UTF8Encoding($false)))
W ("missing: " + $missing.Count + " (restorable: " + $lines.Count + ")")
W ("list written: " + $listPath)
W "DONE"
