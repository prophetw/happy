param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Continue"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $configPath)) { Write-Error "Missing config.json in $InstallDir"; exit 1 }
$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json

$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

Write-Host "=== Happy Windows Client & Worker Status ==="
Write-Host "RuntimeMode : $runtimeMode"
Write-Host "Instance    : $($cfg.instanceName)"
Write-Host "InstallDir  : $InstallDir"
Write-Host "Web URL     : http://127.0.0.1:$($cfg.port)/"
Write-Host "Setup URL   : http://127.0.0.1:$($cfg.port)/client-setup"
Write-Host "RemoteOrigin: $($cfg.remoteOrigin)"
if ($runtimeMode -eq "windows") {
    Write-Host "ProjectDir  : $($cfg.windowsProjectDir) (Native Windows)"
    Write-Host "StateDir    : $($cfg.windowsStateDir)"
} else {
    Write-Host "WSL2 Distro : $($cfg.wslDistro)"
    Write-Host "ProjectMap  : $($cfg.windowsProjectDir) <-> $($cfg.wslProjectDir)"
    Write-Host "WSL State   : $($cfg.wslStateDir)"
}

try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($cfg.port)/api/local/health" -TimeoutSec 2
    Write-Host "Web Launcher: RUNNING (ok=$($health.ok), mode=$($health.runtimeMode))"
} catch {
    Write-Host "Web Launcher: STOPPED"
}

if ($runtimeMode -eq "windows") {
    $nodeExe = Join-Path $InstallDir "runtime-win\node.exe"
    $bootScript = Join-Path $InstallDir "worker-win\worker-bootstrap.mjs"
    if ((Test-Path $nodeExe) -and (Test-Path $bootScript)) {
        $wStatus = (& $nodeExe $bootScript worker-status --config $configPath 2>&1 | Out-String).Trim()
        Write-Host "Win Worker  : $wStatus"
    } else {
        Write-Host "Win Worker  : RUNTIME_MISSING"
    }
} else {
    $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
    $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
    $wStatus = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh worker-status $cfg.wslStateDir 2>&1
    Write-Host "WSL2 Worker : $wStatus"
}
