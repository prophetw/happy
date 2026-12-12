param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Continue"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $configPath)) { Write-Error "Missing config.json in $InstallDir"; exit 1 }
$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json

Write-Host "=== Happy Windows Client & Worker Status ==="
Write-Host "Instance    : $($cfg.instanceName)"
Write-Host "InstallDir  : $InstallDir"
Write-Host "Web URL     : http://127.0.0.1:$($cfg.port)/"
Write-Host "Setup URL   : http://127.0.0.1:$($cfg.port)/client-setup"
Write-Host "RemoteOrigin: $($cfg.remoteOrigin)"
Write-Host "ProjectMap  : $($cfg.windowsProjectDir) <-> $($cfg.wslProjectDir)"

try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($cfg.port)/api/local/health" -TimeoutSec 2
    Write-Host "Web Launcher: RUNNING (ok=$($health.ok))"
} catch {
    Write-Host "Web Launcher: STOPPED"
}

$wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
$wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
$wStatus = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh worker-status $cfg.wslStateDir 2>&1
Write-Host "WSL2 Worker : $wStatus"
