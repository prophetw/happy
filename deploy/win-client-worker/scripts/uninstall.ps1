param(
    [string]$InstallDir = "",
    [switch]$KeepState,
    [switch]$RemoveState,
    [switch]$RemoveWslState,
    [switch]$NonInteractive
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
if ($KeepState -and ($RemoveState -or $RemoveWslState)) {
    throw "Cannot specify -KeepState together with -RemoveState or -RemoveWslState."
}
$purgeState = [bool]($RemoveState -or $RemoveWslState)
if (-not $KeepState -and -not $purgeState -and -not $NonInteractive -and [Environment]::UserInteractive) {
    Write-Host ""
    Write-Host "卸载 Happy Windows 实例：$InstallDir"
    Write-Host "  [1] 保留本机配置与状态（默认，重装后可继续使用）"
    Write-Host "  [2] 完全清除本实例本地数据（不影响项目目录、个人 CLI 配置、其他实例和云端历史）"
    $choice = Read-Host "请选择 [1/2]（直接回车默认为 1）"
    if ($choice -and $choice.Trim() -eq "2") {
        $confirm = Read-Host "请输入 DELETE 确认完全清除本实例本地数据"
        if ($confirm -eq "DELETE") {
            $purgeState = $true
        } else {
            Write-Host "未确认 DELETE，将保留本机配置与状态。"
        }
    }
}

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
    $consoleLink = Join-Path $desktop "Happy 本机配置 ($($cfg.instanceName)).lnk"
    if (Test-Path $consoleLink) { Remove-Item -Force $consoleLink -ErrorAction SilentlyContinue }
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
        $resolvedState = [System.IO.Path]::GetFullPath($winStateDir).TrimEnd('\')
        $stateRoot = [System.IO.Path]::GetPathRoot($resolvedState).TrimEnd('\')
        $userHome = if ($env:USERPROFILE) { [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') } else { "" }
        $projDir = if ($cfg -and $cfg.windowsProjectDir) { [System.IO.Path]::GetFullPath([string]$cfg.windowsProjectDir).TrimEnd('\') } else { "" }
        $containsProj = $projDir -and ($resolvedState.Equals($projDir, [System.StringComparison]::OrdinalIgnoreCase) -or $projDir.StartsWith($resolvedState + '\', [System.StringComparison]::OrdinalIgnoreCase))
        if (-not $resolvedState -or $resolvedState.Equals($stateRoot, [System.StringComparison]::OrdinalIgnoreCase) -or ($userHome -and $resolvedState.Equals($userHome, [System.StringComparison]::OrdinalIgnoreCase)) -or $containsProj) {
            throw "Refusing to remove unsafe state directory: $resolvedState"
        }
        if (Test-Path $resolvedState) { Remove-Item -Recurse -Force $resolvedState -ErrorAction SilentlyContinue }
        if (Test-Path $configPath) { Remove-Item -Force $configPath -ErrorAction SilentlyContinue }
        Write-Host "Removed native Windows state and config: $resolvedState"
    } else {
        Write-Host "Preserved native Windows private state at: $winStateDir (pass -RemoveState to delete)"
    }
} elseif ($purgeState -and (Test-Path $configPath)) {
    Remove-Item -Force $configPath -ErrorAction SilentlyContinue
}

Write-Host "Uninstall actions finished (mode=$runtimeMode). Remaining directory if any: $InstallDir"
