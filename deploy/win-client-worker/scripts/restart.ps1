param(
    [string]$InstallDir = "",
    [switch]$OpenBrowser,
    [switch]$OpenConsole,
    [switch]$StartWorker,
    [switch]$LauncherOnly,
    [switch]$TasksConfirmed,
    [switch]$WorkerOnly
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "Missing config.json in $InstallDir"
}

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

if ($runtimeMode -eq 'windows') {
    & "$PSScriptRoot\stop.ps1" -InstallDir $InstallDir -LauncherOnly:$LauncherOnly -WorkerOnly:$WorkerOnly -PreserveWorkerIntent -TasksConfirmed:$TasksConfirmed
    if ($LASTEXITCODE -ne 0) { throw '停止失败，未继续重启。' }
    & "$PSScriptRoot\start.ps1" -InstallDir $InstallDir -LauncherOnly:$LauncherOnly -StartWorker:($WorkerOnly -or $StartWorker) -ResumePaired -OpenBrowser:$OpenBrowser -OpenConsole:$OpenConsole
    exit 0
}

$intentBefore = Get-LauncherIntentState $InstallDir
$wasWorkerRunning = $false
if ($cfg.wslDistro -and $cfg.wslStateDir) {
    $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
    $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
    $st = (& wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh worker-status $cfg.wslStateDir 2>$null | Out-String).Trim()
    if ($st -like "RUNNING:*") { $wasWorkerRunning = $true }
}

if ($WorkerOnly) {
    & (Join-Path $InstallDir "scripts\stop.ps1") -InstallDir $InstallDir -WorkerOnly -PreserveWorkerIntent
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -StartWorker
    exit 0
}

& (Join-Path $InstallDir "scripts\stop.ps1") -InstallDir $InstallDir -LauncherOnly:$LauncherOnly -PreserveWorkerIntent

$deadline = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $deadline) {
    $portInfo = Get-LoopbackPortOwnerInfo ([int]$cfg.port)
    if (-not $portInfo.inUse) { break }
    Start-Sleep -Milliseconds 200
}

if ($LauncherOnly) {
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -LauncherOnly -OpenBrowser:$OpenBrowser -OpenConsole:$OpenConsole
} else {
    $shouldStartWorker = [bool]($StartWorker -or $wasWorkerRunning)
    if ($shouldStartWorker) {
        & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:$OpenBrowser -OpenConsole:$OpenConsole -StartWorker
    } else {
        # Respect explicit stop (or unpaired state) by restarting launcher without forcing worker start
        if ($intentBefore.workerDesired -eq "stopped") {
            Write-Host "Respecting previous explicit Worker stop; restarting Web Launcher only."
        }
        & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:$OpenBrowser -OpenConsole:$OpenConsole -NoAutoWorker
    }
}
