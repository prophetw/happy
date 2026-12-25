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

$aclHelpers = Join-Path $InstallDir "scripts\acl-helpers.ps1"
if (Test-Path -LiteralPath $aclHelpers -PathType Leaf) {
    . $aclHelpers
}

# Gracefully close HappyDesktop.exe and clean its autostart entry for THIS instance if installed
$desktopExe = Join-Path $InstallDir "HappyDesktop.exe"
if (-not (Test-Path -LiteralPath $desktopExe -PathType Leaf)) {
    $desktopExe = Join-Path $InstallDir "desktop\HappyDesktop.exe"
}
if (Test-Path -LiteralPath $desktopExe -PathType Leaf) {
    try {
        $autostartProc = Start-Process -FilePath $desktopExe -ArgumentList @("--install-dir", $InstallDir, "--disable-autostart") -WindowStyle Hidden -PassThru -ErrorAction Stop
        if ($autostartProc) { [void]$autostartProc.WaitForExit(8000) }
    } catch {}
    if (Get-Command Stop-HappyInstanceDesktopGracefully -ErrorAction SilentlyContinue) {
        Stop-HappyInstanceDesktopGracefully $InstallDir 8 | Out-Null
    } else {
        try {
            $quitProc = Start-Process -FilePath $desktopExe -ArgumentList @("--install-dir", $InstallDir, "--quit-desktop") -WindowStyle Hidden -PassThru -ErrorAction Stop
            if ($quitProc) { [void]$quitProc.WaitForExit(8000) }
        } catch {}
    }
}

$stopScript = Join-Path $InstallDir "scripts\stop.ps1"
if (Test-Path $stopScript) {
    & $stopScript -InstallDir $InstallDir
}

# Protect active detached coding tasks: never blindly taskkill everything under $InstallDir.
if (Get-Command Inspect-HappyInstanceProcesses -ErrorAction SilentlyContinue) {
    $postStop = Inspect-HappyInstanceProcesses $InstallDir
    if ($postStop.ActiveTaskProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[UNINSTALL_BLOCKED_ACTIVE_TASK]")
        [Console]::Error.WriteLine("Refusing to remove runtime files while active detached coding task(s) are running:")
        foreach ($tp in $postStop.ActiveTaskProcesses) {
            [Console]::Error.WriteLine("  PID=$($tp.ProcessId) Name=$($tp.Name) Exe=$($tp.ExecutablePath)")
        }
        exit 3
    }
    foreach ($p in @($postStop.DesktopProcesses + $postStop.LauncherProcesses)) {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
    foreach ($hd in $postStop.HostedDotRoots) {
        try { & taskkill.exe /PID $hd.ProcessId /T /F 2>$null | Out-Null } catch {}
    }
    Start-Sleep -Milliseconds 400
    $postCleanup = Inspect-HappyInstanceProcesses $InstallDir
    foreach ($hp in $postCleanup.HostedDotProcesses) {
        try { Stop-Process -Id $hp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
}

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

foreach ($dirName in @("web", "launcher", "runtime-win", "worker-win", "desktop", "logs")) {
    $p = Join-Path $InstallDir $dirName
    if (Test-Path $p) { Remove-Item -Recurse -Force $p -ErrorAction SilentlyContinue }
}
foreach ($fileName in @(
    "HappyDesktop.exe",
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
        $desktopWebview = Join-Path $InstallDir "desktop-webview"
        if (Test-Path $desktopWebview) { Remove-Item -Recurse -Force $desktopWebview -ErrorAction SilentlyContinue }
        if (Test-Path $configPath) { Remove-Item -Force $configPath -ErrorAction SilentlyContinue }
        Write-Host "Removed native Windows state and config: $resolvedState"
    } else {
        Write-Host "Preserved native Windows private state at: $winStateDir (pass -RemoveState to delete)"
    }
} elseif ($purgeState -and (Test-Path $configPath)) {
    Remove-Item -Force $configPath -ErrorAction SilentlyContinue
}

# Remove scripts directory and empty $InstallDir (strictly protecting workspace/ or any remaining user files).
try {
    $cwd = (Get-Location).Path
    if ($cwd -and $cwd.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        Set-Location ([System.IO.Path]::GetTempPath())
    }
} catch {}
$scriptsDir = Join-Path $InstallDir "scripts"
if (Test-Path -LiteralPath $scriptsDir) {
    Remove-Item -Recurse -Force $scriptsDir -ErrorAction SilentlyContinue
}
if ($purgeState -and (Test-Path -LiteralPath $InstallDir -PathType Container)) {
    $remainingItems = @(Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
    if ($remainingItems.Count -eq 0) {
        Remove-Item -Force $InstallDir -ErrorAction SilentlyContinue
    }
}

Write-Host "Uninstall actions finished (mode=$runtimeMode). Remaining directory if any: $InstallDir"
