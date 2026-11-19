param([string]$dev)

$ErrorActionPreference = 'Continue'
$out = 'D:\dsc\.tmp-restore'
$log = Join-Path $out 'diff.log'
if (Test-Path $log) { Remove-Item $log -Force }
function W($s) { Add-Content -LiteralPath $log -Value ([string]$s) -Encoding UTF8 }

W ("=== diff at " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " ===")

# ---- 1. list shadow copies ----
W "=== shadow devices ==="
$found = 0
foreach ($i in 1..64) {
  $p = "\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy$i"
  $ok = $false
  $di = $null
  try { $di = New-Object System.IO.DirectoryInfo $p; $null = $di.GetFileSystemInfos(); $ok = $true } catch { $ok = $false }
  if ($ok) {
    $found++
    $ct = '?'
    $mt = '?'
    try { $ct = $di.CreationTime.ToString('yyyy-MM-dd HH:mm:ss') } catch { }
    try { $mt = $di.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') } catch { }
    W ("  " + $i + "`tcreated=" + $ct + "`tmodified=" + $mt)
  }
}
W ("devices found: " + $found)

if (-not $dev) { W "NO_DEVICE_ARG - listing only"; return }

$snapRoot = $dev + '\Users\waq'
$liveRoot = 'C:\Users\waq'
W ("snapshot root: " + $snapRoot)
W ("live root    : " + $liveRoot)
if (-not (Test-Path -LiteralPath $snapRoot)) { W "SNAPSHOT_ROOT_MISSING"; return }

# ---- 2. walk ----
function Walk([string]$root, [string]$label, [bool]$skipTemp) {
  $sw = New-Object System.IO.StreamWriter((Join-Path $out ($label + '.tsv')), $false, (New-Object System.Text.UTF8Encoding($false)))
  $stack = New-Object System.Collections.Stack
  $stack.Push('')
  $n = 0
  $dirs = 0
  try {
    while ($stack.Count -gt 0) {
      $rel = $stack.Pop()
      $dir = if ($rel -eq '') { $root } else { Join-Path $root $rel }
      $di = $null
      try { $di = New-Object System.IO.DirectoryInfo $dir } catch { continue }
      $entries = $null
      try { $entries = $di.GetFileSystemInfos() } catch { continue }
      foreach ($e in $entries) {
        $r = if ($rel -eq '') { $e.Name } else { $rel + '\' + $e.Name }
        if ($skipTemp -and ($r -ieq 'AppData\Local\Temp' )) { continue }
        $isDir = (($e.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0)
        if ($isDir) {
          $sw.WriteLine("D`t" + $r)
          $dirs++
          $isReparse = (($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
          if (-not $isReparse) { $stack.Push($r) }
        } else {
          $len = 0
          try { $len = $e.Length } catch { }
          $sw.WriteLine("F`t" + $len + "`t" + $r)
        }
        $n++
        if (($n % 25000) -eq 0) { W ("  " + $label + " progress: " + $n + " entries") }
      }
    }
  } finally { $sw.Dispose() }
  W ("  " + $label + " done: " + $n + " entries, " + $dirs + " dirs")
}

Walk $snapRoot 'snapshot' $true
Walk $liveRoot 'live' $true

# ---- 3. compare ----
function Load-Tsv([string]$path) {
  $files = @{}
  $dirs = @{}
  $sr = New-Object System.IO.StreamReader($path, (New-Object System.Text.UTF8Encoding($false)))
  try {
    while (($line = $sr.ReadLine()) -ne $null) {
      if ($line.Length -lt 2) { continue }
      if ($line[0] -eq 'D') {
        $dirs[$line.Substring(2)] = $true
      } elseif ($line[0] -eq 'F') {
        $rest = $line.Substring(2)
        $tab = $rest.IndexOf("`t")
        if ($tab -gt 0) {
          $lenStr = $rest.Substring(0, $tab)
          $p = $rest.Substring($tab + 1)
          $len = 0
          [void][long]::TryParse($lenStr, [ref]$len)
          $files[$p] = $len
        }
      }
    }
  } finally { $sr.Dispose() }
  return @{ files = $files; dirs = $dirs }
}

$snap = Load-Tsv (Join-Path $out 'snapshot.tsv')
$live = Load-Tsv (Join-Path $out 'live.tsv')

# ---- 4. deleted ----
$delFiles = New-Object System.Collections.Generic.List[object]
$totalBytes = [long]0
foreach ($k in $snap.files.Keys) {
  if (-not $live.files.ContainsKey($k) -and -not $live.dirs.ContainsKey($k)) {
    $len = $snap.files[$k]
    $totalBytes += $len
    $delFiles.Add([pscustomobject]@{ path = $k; len = $len })
  }
}
$delDirs = New-Object System.Collections.Generic.List[string]
foreach ($k in $snap.dirs.Keys) {
  if (-not $live.dirs.ContainsKey($k)) { $delDirs.Add($k) }
}

$sorted = $delFiles | Sort-Object path
$sw = New-Object System.IO.StreamWriter((Join-Path $out 'deleted-files.tsv'), $false, (New-Object System.Text.UTF8Encoding($false)))
foreach ($d in $sorted) { $sw.WriteLine($d.len.ToString() + "`t" + $d.path) }
$sw.Dispose()

$delDirs | Sort-Object | Set-Content -LiteralPath (Join-Path $out 'deleted-dirs.txt') -Encoding UTF8

W ""
W "=== RESULT ==="
W ("snapshot files: " + $snap.files.Count + ", dirs: " + $snap.dirs.Count)
W ("live files    : " + $live.files.Count + ", dirs: " + $live.dirs.Count)
W ("deleted files : " + $delFiles.Count + ", bytes: " + $totalBytes + " (" + [math]::Round($totalBytes/1MB,1) + " MB)")
W ("deleted dirs  : " + $delDirs.Count)

W ""
W "=== deleted by top-level folder ==="
$group = @{}
foreach ($d in $delFiles) {
  $p = $d.path
  $idx = $p.IndexOf('\')
  $top = if ($idx -gt 0) { $p.Substring(0, $idx) } else { $p }
  if (-not $group.ContainsKey($top)) { $group[$top] = @{ n = 0; b = [long]0 } }
  $group[$top].n = $group[$top].n + 1
  $group[$top].b = $group[$top].b + $d.len
}
$group.GetEnumerator() | Sort-Object { $_.Value.b } -Descending | ForEach-Object {
  W ("  " + $_.Key + "`tcount=" + $_.Value.n + "`tsize=" + [math]::Round($_.Value.b/1MB,1) + " MB")
}

W ""
W "=== top 40 deleted paths ==="
$sorted | Select-Object -First 40 | ForEach-Object { W ("  " + $_.len + "`t" + $_.path) }

W "DONE"
