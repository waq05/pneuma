$out = 'D:\dsc\.tmp-restore'
$log = Join-Path $out 'pick.log'
if (Test-Path $log) { Remove-Item $log -Force }
function W($s) { Add-Content -LiteralPath $log -Value ([string]$s) -Encoding UTF8 }

W ("=== pick at " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " ===")

# files whose mtime tracks "when the snapshot was taken"
$probes = @(
  'Users\waq\NTUSER.DAT',
  'Windows\System32\winevt\Logs\System.evtx',
  'Users\waq\.bash_history',
  'Users\waq\err.log',
  'Users\waq\out.log'
)

foreach ($i in 1..64) {
  $p = "\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy$i"
  $ok = $false
  try { $di = New-Object System.IO.DirectoryInfo $p; $null = $di.GetFileSystemInfos(); $ok = $true } catch { $ok = $false }
  if (-not $ok) { continue }
  W ("--- device " + $i + " ---")
  foreach ($t in $probes) {
    $f = $p + '\' + $t
    try {
      $fi = New-Object System.IO.FileInfo $f
      if ($fi.Exists) {
        W ("  " + $t + "`tmtime=" + $fi.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + "`tlen=" + $fi.Length)
      } else {
        W ("  " + $t + "`tMISSING")
      }
    } catch { W ("  " + $t + "`tERR " + $_.Exception.Message) }
  }
  try {
    $n = ([System.IO.Directory]::GetFileSystemEntries($p + '\Users\waq')).Count
    W ("  Users\waq entries: " + $n)
  } catch { W ("  Users\waq entries: ERR") }
}
W "DONE"
