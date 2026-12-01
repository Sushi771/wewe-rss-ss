[CmdletBinding()]
param(
  [switch]$SkipBuild,
  [switch]$NoLaunch
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ServerDir = Join-Path $RepoRoot 'apps\server'
$RuntimeDir = Join-Path $RepoRoot '.desktop-runtime'
$CompileCacheDir = Join-Path $RuntimeDir 'compile-cache'
$LauncherSource = Join-Path $PSScriptRoot 'WeWeRssLauncher.cs'
$LauncherExe = Join-Path $RuntimeDir 'WeWe-RSS.exe'
$IconPath = Join-Path $RepoRoot 'assets\wewe-rss.ico'
$BundlePath = Join-Path $ServerDir 'dist\server.bundle.cjs'

function Write-Step([string]$Step, [string]$Message) {
  Write-Host "[$Step] $Message" -ForegroundColor Cyan
}

function Find-CscCompiler {
  $candidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      return $candidate
    }
  }
  throw 'Cannot find Windows .NET Framework csc.exe compiler (v4.0.30319).'
}

function Stop-RunningDesktopInstance {
  if (Test-Path $LauncherExe) {
    Write-Step '1/6' 'Stopping existing WeWe-RSS desktop instance (if running)...'
    try {
      $p = Start-Process -FilePath $LauncherExe -ArgumentList '--stop' -PassThru -WindowStyle Hidden
      if ($p) {
        $null = $p.WaitForExit(6000)
      }
    } catch {
      # Best-effort graceful stop
    }
    Get-Process -Name 'WeWe-RSS' -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        if ($_.Path -and ($_.Path -ieq $LauncherExe)) {
          Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
      } catch {}
    }
  } else {
    Write-Step '1/6' 'Preparing desktop runtime directory...'
  }

  # Also stop any old local server process spawned from this same workspace so the rebuilt bundle takes effect.
  try {
    $repoEscaped = [regex]::Escape($RepoRoot)
    $oldNodes = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object {
      $_.CommandLine -and (
        ($_.CommandLine -match $repoEscaped) -or
        ($_.CommandLine -match 'dist[\\/]apps[\\/]server[\\/]src[\\/]main' -and $_.CommandLine -notmatch 'node_modules') -or
        ($_.CommandLine -match 'dist[\\/]server\.bundle\.cjs')
      )
    }
    foreach ($proc in $oldNodes) {
      # Confirm it actually listens on port 4000 or belongs to this repo before stopping.
      $ownsPort = Get-NetTCPConnection -OwningProcess $proc.ProcessId -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue
      if ($ownsPort -or ($proc.CommandLine -match $repoEscaped)) {
        Write-Host "  Stopping previous WeWe-RSS server process (PID $($proc.ProcessId))..." -ForegroundColor DarkGray
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {
    # Non-fatal
  }

  Start-Sleep -Milliseconds 300
}

function New-ShortcutFile([string]$ShortcutPath, [string]$TargetPath, [string]$WorkingDir, [string]$IconLocation, [string]$Description) {
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($ShortcutPath)
  $shortcut.TargetPath = $TargetPath
  $shortcut.WorkingDirectory = $WorkingDir
  if (Test-Path $IconLocation) {
    $shortcut.IconLocation = "$IconLocation,0"
  }
  $shortcut.Description = $Description
  $shortcut.WindowStyle = 1
  $shortcut.Save()
}

Write-Host ''
Write-Host '=======================================================' -ForegroundColor Green
Write-Host '  WeWe-RSS Desktop One-Click Installer' -ForegroundColor Green
Write-Host '=======================================================' -ForegroundColor Green
Write-Host "Workspace: $RepoRoot" -ForegroundColor DarkGray
Write-Host ''

# Validate Node.js & pnpm
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js not found. Please install Node.js 20.9+ first.'
}
$nodeVersion = (& node -v).Trim()
Write-Host "Node.js: $nodeVersion" -ForegroundColor DarkGray

$pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
if (-not $pnpmCmd) {
  throw 'pnpm not found. Please install pnpm (e.g. `corepack enable` or `npm i -g pnpm`) first.'
}

Stop-RunningDesktopInstance
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
New-Item -ItemType Directory -Force -Path $CompileCacheDir | Out-Null

Push-Location $RepoRoot
try {
  if (-not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
    Write-Step '2/6' 'Installing dependencies (pnpm install)...'
    & pnpm install
    if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
  } else {
    Write-Step '2/6' 'Dependencies already installed (node_modules found).'
  }

  $prismaReady = $false
  Push-Location $ServerDir
  try {
    & node -e "const { PrismaClient } = require('@prisma/client'); if (typeof PrismaClient !== 'function') process.exit(1);" 2>$null
    if ($LASTEXITCODE -eq 0) { $prismaReady = $true }
  } finally {
    Pop-Location
  }
  if (-not $prismaReady) {
    Write-Host '  Generating Prisma client...' -ForegroundColor DarkGray
    & pnpm --filter server exec prisma generate
    if ($LASTEXITCODE -ne 0) { throw "prisma generate failed with exit code $LASTEXITCODE" }
  }

  if (-not $SkipBuild) {
    Write-Step '3/6' 'Building server (with fast single-file bundle) and web UI...'
    & pnpm build:server
    if ($LASTEXITCODE -ne 0) { throw "pnpm build:server failed with exit code $LASTEXITCODE" }
    & pnpm build:web
    if ($LASTEXITCODE -ne 0) { throw "pnpm build:web failed with exit code $LASTEXITCODE" }
  } elseif (-not (Test-Path $BundlePath)) {
    Write-Step '3/6' 'Fast bundle missing; building server bundle...'
    & pnpm build:server
    if ($LASTEXITCODE -ne 0) { throw "pnpm build:server failed with exit code $LASTEXITCODE" }
  } else {
    Write-Step '3/6' 'Skipping build (-SkipBuild specified).'
  }

  Write-Step '4/6' 'Pre-warming Node.js V8 compile cache & executable hash cache...'
  if (Test-Path $BundlePath) {
    Push-Location $ServerDir
    try {
      $prevCache = $env:NODE_COMPILE_CACHE
      $prevWarmup = $env:WEWE_WARMUP_ONLY
      $env:NODE_COMPILE_CACHE = $CompileCacheDir
      $env:WEWE_WARMUP_ONLY = '1'
      & node $BundlePath | Out-Null
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "Warmup exited with code $LASTEXITCODE (non-fatal)."
      }
      # Pre-populate node.exe hash cache so even the very first cold start skips hashing node.exe.
      & node -e "const fs=require('fs'),path=require('path'),{createHash}=require('crypto');const p=process.execPath,s=fs.lstatSync(p,{bigint:true});const key=p+'|'+s.size+'|'+s.mtimeNs+'|'+s.ino;const h=createHash('sha256').update(fs.readFileSync(p)).digest('hex');fs.writeFileSync(path.join(process.env.NODE_COMPILE_CACHE,'node-exec-hash.json'),JSON.stringify({key,hash:h}));" | Out-Null
    } finally {
      $env:NODE_COMPILE_CACHE = $prevCache
      $env:WEWE_WARMUP_ONLY = $prevWarmup
      Pop-Location
    }
  }

  Write-Step '5/6' 'Compiling native Windows desktop launcher (WeWe-RSS.exe)...'
  $csc = Find-CscCompiler
  $cscArgs = @(
    '/nologo',
    '/utf8output',
    '/codepage:65001',
    '/optimize+',
    '/target:winexe',
    "/out:$LauncherExe",
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll'
  )
  if (Test-Path $IconPath) {
    $cscArgs += "/win32icon:$IconPath"
  }
  $cscArgs += $LauncherSource

  & $csc @cscArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to compile desktop launcher ($LauncherSource), exit code $LASTEXITCODE."
  }

  Write-Step '6/6' 'Creating Desktop and Start Menu shortcuts...'
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $programsDir = [Environment]::GetFolderPath('Programs')
  $desktopLnk = Join-Path $desktopDir 'WeWe-RSS.lnk'
  $startMenuLnk = Join-Path $programsDir 'WeWe-RSS.lnk'

  New-ShortcutFile -ShortcutPath $desktopLnk -TargetPath $LauncherExe -WorkingDir $RepoRoot -IconLocation $IconPath -Description 'WeWe-RSS Desktop App'
  New-ShortcutFile -ShortcutPath $startMenuLnk -TargetPath $LauncherExe -WorkingDir $RepoRoot -IconLocation $IconPath -Description 'WeWe-RSS Desktop App'

  Write-Host ''
  Write-Host '[OK] Installation complete!' -ForegroundColor Green
  Write-Host "  Desktop shortcut   : $desktopLnk" -ForegroundColor White
  Write-Host "  Start Menu shortcut: $startMenuLnk" -ForegroundColor White
  Write-Host "  Desktop launcher   : $LauncherExe" -ForegroundColor White
  Write-Host ''

  if (-not $NoLaunch) {
    Write-Host 'Launching WeWe-RSS desktop app...' -ForegroundColor Cyan
    Start-Process -FilePath $LauncherExe -WorkingDirectory $RepoRoot
  }
} finally {
  Pop-Location
}
