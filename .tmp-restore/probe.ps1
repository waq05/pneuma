$ErrorActionPreference = 'Continue'
$out = New-Object System.Collections.Generic.List[string]
function W($s) { $out.Add([string]$s) }

W ("=== probe at " + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + " ===")
W ("user: " + [System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
W ("admin: " + ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
W ("cwd: " + (Get-Location).Path)
W ("TEMP: " + $env:TEMP)
W ("TEMP\dev-manual-smoke exists: " + (Test-Path (Join-Path $env:TEMP 'dev-manual-smoke')))
W ("USERPROFILE: " + $env:USERPROFILE)

W ""
W "=== drives ==="
Get-CimInstance Win32_LogicalDisk | ForEach-Object {
  W ("  " + $_.DeviceID + " " + $_.DriveType + " free=" + [math]::Round($_.FreeSpace/1GB,1) + "GB size=" + [math]::Round($_.Size/1GB,1) + "GB")
}

W ""
W "=== C:\Users ==="
Get-ChildItem 'C:\Users' -Force -ErrorAction SilentlyContinue | ForEach-Object { W ("  " + $_.Mode + "  " + $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + "  " + $_.Name) }

W ""
W "=== C:\Users\waq top-level ==="
$waq = 'C:\Users\waq'
if (Test-Path $waq) {
  Get-ChildItem $waq -Force -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object {
    $t = if ($_.PSIsContainer) { 'DIR ' } else { 'FILE' }
    W ("  " + $t + "  " + $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + "  " + $_.Length + "  " + $_.Name)
  }
  W ("  count: " + (Get-ChildItem $waq -Force -ErrorAction SilentlyContinue | Measure-Object).Count)
} else { W "  MISSING" }

W ""
W "=== key subdir counts under C:\Users\waq ==="
$subs = @('Desktop','Documents','Downloads','Pictures','Videos','Music','AppData','AppData\Roaming','AppData\Local','.dsc','.ssh','.gitconfig','.claude','source','.vscode','.cache','.config')
foreach ($s in $subs) {
  $p = Join-Path $waq $s
  if (Test-Path $p) {
    if ((Get-Item $p).PSIsContainer) {
      $n = (Get-ChildItem $p -Force -ErrorAction SilentlyContinue | Measure-Object).Count
      W ("  " + $s + " = DIR, children=" + $n + ", mtime=" + (Get-Item $p).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
    } else {
      W ("  " + $s + " = FILE, size=" + (Get-Item $p).Length + ", mtime=" + (Get-Item $p).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
    }
  } else { W ("  " + $s + " = MISSING") }
}

W ""
W "=== shadow copies: vssadmin ==="
$v = & vssadmin list shadows 2>&1
foreach ($line in $v) { W ("  " + $line) }

W ""
W "=== shadow copies: CIM ==="
try { Get-CimInstance Win32_ShadowCopy -ErrorAction Stop | ForEach-Object { W ("  " + $_.InstallDate + " | " + $_.VolumeName + " | " + $_.DeviceObject + " | " + $_.ID) } } catch { W ("  CIM error: " + $_.Exception.Message) }

W ""
W "=== UNC C$ test ==="
try { $null = Get-ChildItem '\\localhost\C$\Users\waq' -Force -ErrorAction Stop; W "  \\localhost\C$\Users\waq readable" } catch { W ("  UNC error: " + $_.Exception.Message) }

W ""
W "=== elevated-less shadow device test ==="
try { $null = Get-ChildItem '\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy1' -Force -ErrorAction Stop; W "  shadow1 readable" } catch { W ("  shadow1 error: " + $_.Exception.Message) }

$text = ($out -join "`r`n")
$dir = 'D:\dsc\.tmp-restore'
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
[System.IO.File]::WriteAllText((Join-Path $dir 'probe.log'), $text, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "PROBE DONE"
