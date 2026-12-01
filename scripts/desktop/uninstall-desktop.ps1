[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$RuntimeDir = Join-Path $RepoRoot '.desktop-runtime'
$LauncherExe = Join-Path $RuntimeDir 'WeWe-RSS.exe'

Write-Host ''
Write-Host 'Uninstalling WeWe-RSS desktop shortcuts and launcher runtime...' -ForegroundColor Cyan

if (Test-Path $LauncherExe) {
  try {
    $p = Start-Process -FilePath $LauncherExe -ArgumentList '--stop' -PassThru -WindowStyle Hidden
    if ($p) {
      $null = $p.WaitForExit(5000)
    }
  } catch {}
  Get-Process -Name 'WeWe-RSS' -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      if ($_.Path -and ($_.Path -ieq $LauncherExe)) {
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
  Start-Sleep -Milliseconds 300
}

$desktopLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'WeWe-RSS.lnk'
$startMenuLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'WeWe-RSS.lnk'

foreach ($lnk in @($desktopLnk, $startMenuLnk)) {
  if (Test-Path $lnk) {
    Remove-Item -LiteralPath $lnk -Force
    Write-Host "  Removed: $lnk" -ForegroundColor Green
  }
}

if (Test-Path $RuntimeDir) {
  Remove-Item -LiteralPath $RuntimeDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "  Cleaned: $RuntimeDir" -ForegroundColor Green
}

Write-Host ''
Write-Host '[OK] WeWe-RSS desktop shortcuts removed (your database, media, and settings were NOT touched).' -ForegroundColor Green
