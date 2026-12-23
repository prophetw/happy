param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Continue"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    Write-Error "Missing config.json in $InstallDir"
    exit 1
}

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

$port = [int]$cfg.port
$intent = Get-LauncherIntentState $InstallDir

Write-Host "=== Happy Windows Client & Worker Status ==="
Write-Host "RuntimeMode : $runtimeMode"
Write-Host "Instance    : $($cfg.instanceName)"
Write-Host "InstallDir  : $InstallDir"
Write-Host "Entry URL   : http://127.0.0.1:$port/"
Write-Host "Setup URL   : http://127.0.0.1:$port/setup"
Write-Host "Console URL : http://127.0.0.1:$port/client-setup"
Write-Host "Formal Web  : $(if ($cfg.formalWebUrl) { $cfg.formalWebUrl } elseif ($cfg.remoteOrigin) { "$($cfg.remoteOrigin)/happy/" } else { '<unconfigured>' })"
Write-Host "RemoteOrigin: $($cfg.remoteOrigin)"
if ($runtimeMode -eq "windows") {
    $winStateDir = if ($cfg.windowsStateDir) { [string]$cfg.windowsStateDir } else { Join-Path $InstallDir "state" }
    Write-Host "ProjectDir  : $($cfg.windowsProjectDir) (Native Windows)"
    Write-Host "StateDir    : $winStateDir"
} else {
    Write-Host "WSL2 Distro : $($cfg.wslDistro)"
    Write-Host "ProjectMap  : $($cfg.windowsProjectDir) <-> $($cfg.wslProjectDir)"
    Write-Host "WSL State   : $($cfg.wslStateDir)"
}

# 1. Web Launcher status (distinguish running, port occupied by another app, or stopped)
$launcherRunning = $false
try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/local/health" -TimeoutSec 2
    $sameDir = $true
    if ($health.installDir) {
        $sameDir = ([System.IO.Path]::GetFullPath([string]$health.installDir).TrimEnd('\')).Equals($InstallDir.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)
    }
    if ($health.ok -and $health.instanceName -eq $cfg.instanceName -and $sameDir) {
        $launcherRunning = $true
        Write-Host "Web Launcher: RUNNING (ok=$($health.ok), mode=$($health.runtimeMode), url=http://127.0.0.1:$port/)"
    } else {
        Write-Host "Web Launcher: PORT_CONFLICT (port $port served by another Happy instance '$($health.instanceName)' at '$($health.installDir)')"
    }
} catch {
    $portOwner = Get-LoopbackPortOwnerInfo $port
    if ($portOwner.inUse) {
        Write-Host "Web Launcher: PORT_CONFLICT (port $port occupied by PID $($portOwner.pid) / $($portOwner.processName))"
    } else {
        Write-Host "Web Launcher: STOPPED (run Open-Happy-Console.cmd or Start-Happy.cmd to start without reinstalling)"
    }
}

# 2. Private state ACL check (Windows native)
if ($runtimeMode -eq "windows") {
    $winStateDir = if ($cfg.windowsStateDir) { [string]$cfg.windowsStateDir } else { Join-Path $InstallDir "state" }
    try {
        $aclCheck = Repair-WindowsPrivateStateAcl -DirPath $winStateDir -VerifyOnly
        if ($aclCheck.ok) {
            Write-Host "State ACL   : OK ($($aclCheck.directoriesChecked) dir(s), $($aclCheck.filesChecked) file(s) readable by current user only)"
        } else {
            Write-Host "State ACL   : DAMAGED ($($aclCheck.code), unreadable=$($aclCheck.unreadableFiles.Count), damagedFiles=$($aclCheck.damagedFiles.Count)) -> Run Repair-Happy.cmd"
        }
    } catch {
        Write-Host "State ACL   : ERROR ($($_.Exception.Message)) -> Run Repair-Happy.cmd"
    }
}

# 3. Worker status
if ($runtimeMode -eq "windows") {
    $nodeExe = Join-Path $InstallDir "runtime-win\node.exe"
    $bootScript = Join-Path $InstallDir "worker-win\worker-bootstrap.mjs"
    if ((Test-Path -LiteralPath $nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $bootScript -PathType Leaf)) {
        $wStatus = (& $nodeExe $bootScript worker-status --config $configPath 2>&1 | Out-String).Trim()
        $intentNote = if ($intent.workerDesired -eq "stopped") { " (explicitly stopped)" } else { "" }
        Write-Host "Win Worker  : $wStatus$intentNote"
    } else {
        Write-Host "Win Worker  : RUNTIME_MISSING"
    }
} else {
    $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
    $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
    $wStatus = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh worker-status $cfg.wslStateDir 2>&1
    Write-Host "WSL2 Worker : $wStatus"
}

Write-Host ""
Write-Host "Quick Commands (no reinstall needed):"
Write-Host "  Open Web     : Open-Happy-Web.cmd"
Write-Host "  Open Console : Open-Happy-Console.cmd"
Write-Host "  Restart      : Restart-Happy.cmd"
Write-Host "  Stop All     : Stop-Happy.cmd  (or -WorkerOnly / -LauncherOnly)"
Write-Host "  Repair ACL   : Repair-Happy.cmd"
