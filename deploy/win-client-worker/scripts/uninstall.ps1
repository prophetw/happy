param(
    [string]$InstallDir = "",
    [switch]$RemoveState,
    [switch]$RemoveWslState
)

$ErrorActionPreference = "Continue"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
$cfg = $null
if (Test-Path $configPath) {
    try { $cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json } catch {}
}

$runtimeMode = "windows"
if ($cfg) {
    if ($cfg.runtimeMode -eq "wsl2") { $runtimeMode = "wsl2" }
    elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) { $runtimeMode = "wsl2" }
}
$purgeState = [bool]($RemoveState -or $RemoveWslState)

$stopScript = Join-Path $InstallDir "scripts\stop.ps1"
if (Test-Path $stopScript) {
    & $stopScript -InstallDir $InstallDir
}

# Terminate any lingering child processes executing out of this install directory (e.g. idle sessions)
try {
    $dirPrefix = $InstallDir.TrimEnd('\') + '\'
    $lingering = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        [int]$_.ProcessId -ne $PID -and $_.ExecutablePath -and ([string]$_.ExecutablePath).StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase)
    })
    foreach ($proc in $lingering) {
        & taskkill.exe /PID $proc.ProcessId /T /F 2>$null | Out-Null
    }
    if ($lingering.Count -gt 0) { Start-Sleep -Milliseconds 500 }
} catch {}

if ($runtimeMode -eq "wsl2" -and $cfg -and $cfg.wslDistro -and $cfg.wslBaseDir) {
    if ($purgeState) {
        & wsl.exe -d $cfg.wslDistro -- rm -rf "$($cfg.wslBaseDir)"
        Write-Host "Removed WSL2 runtime and state: $($cfg.wslBaseDir)"
    } else {
        & wsl.exe -d $cfg.wslDistro -- rm -rf "$($cfg.wslRuntimeDir)"
        Write-Host "Removed WSL2 runtime: $($cfg.wslRuntimeDir) (state preserved at $($cfg.wslStateDir))"
    }
}

$desktop = [Environment]::GetFolderPath("Desktop")
if ($cfg -and $desktop) {
    $lnk = Join-Path $desktop "Happy Client ($($cfg.instanceName)).lnk"
    if (Test-Path $lnk) { Remove-Item -Force $lnk -ErrorAction SilentlyContinue }
}

foreach ($dirName in @("web", "launcher", "runtime-win", "worker-win", "logs")) {
    $p = Join-Path $InstallDir $dirName
    if (Test-Path $p) { Remove-Item -Recurse -Force $p -ErrorAction SilentlyContinue }
}
foreach ($fileName in @(
    "Start-Happy.cmd", "Stop-Happy.cmd", "Restart-Happy.cmd", "Status-Happy.cmd",
    "Open-Happy-Web.cmd", "Open-Happy-Console.cmd", "Repair-Happy.cmd", "Uninstall-Happy.cmd", "happy.cmd",
    "VERSION", "defaults.json", "README-WINDOWS.md", "launcher.pid", "launcher-state.json",
    "worker-registration.json", "worker-status.json", "worker-enrollment.json", "config.json.bak"
)) {
    $p = Join-Path $InstallDir $fileName
    if (Test-Path $p) { Remove-Item -Force $p -ErrorAction SilentlyContinue }
}

if ($runtimeMode -eq "windows") {
    $winStateDir = if ($cfg -and $cfg.windowsStateDir) { [string]$cfg.windowsStateDir } else { Join-Path $InstallDir "state" }
    if ($purgeState) {
        if (Test-Path $winStateDir) { Remove-Item -Recurse -Force $winStateDir -ErrorAction SilentlyContinue }
        if (Test-Path $configPath) { Remove-Item -Force $configPath -ErrorAction SilentlyContinue }
        Write-Host "Removed native Windows state and config: $winStateDir"
    } else {
        Write-Host "Preserved native Windows private state at: $winStateDir (pass -RemoveState to delete)"
    }
} elseif ($purgeState -and (Test-Path $configPath)) {
    Remove-Item -Force $configPath -ErrorAction SilentlyContinue
}

Write-Host "Uninstall actions finished (mode=$runtimeMode). Remaining directory if any: $InstallDir"
