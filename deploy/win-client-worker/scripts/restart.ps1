param(
    [string]$InstallDir = "",
    [switch]$OpenBrowser,
    [switch]$StartWorker
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path $configPath)) { throw "Missing config.json in $InstallDir" }
$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json

$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

$wasWorkerRunning = $false
if ($runtimeMode -eq "windows") {
    $nodeExe = Join-Path $InstallDir "runtime-win\node.exe"
    $bootScript = Join-Path $InstallDir "worker-win\worker-bootstrap.mjs"
    if ((Test-Path $nodeExe) -and (Test-Path $bootScript)) {
        $st = (& $nodeExe $bootScript worker-status --config $configPath 2>$null | Out-String).Trim()
        if ($st -like "RUNNING:*") { $wasWorkerRunning = $true }
    }
} elseif ($cfg.wslDistro -and $cfg.wslStateDir) {
    $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
    $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
    $st = (& wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh worker-status $cfg.wslStateDir 2>$null | Out-String).Trim()
    if ($st -like "RUNNING:*") { $wasWorkerRunning = $true }
}

& (Join-Path $InstallDir "scripts\stop.ps1") -InstallDir $InstallDir

$deadline = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $deadline) {
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, [int]$cfg.port)
        $listener.Start()
        $listener.Stop()
        break
    } catch {
        Start-Sleep -Milliseconds 200
    } finally {
        if ($listener) { $listener.Stop() }
    }
}

$shouldStartWorker = [bool]($StartWorker -or $wasWorkerRunning)
& (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:$OpenBrowser -StartWorker:$shouldStartWorker
