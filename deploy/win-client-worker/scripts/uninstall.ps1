param(
    [string]$InstallDir = "",
    [switch]$RemoveWslState
)

$ErrorActionPreference = "Continue"
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
$cfg = $null
if (Test-Path $configPath) {
    $cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
}

& (Join-Path $InstallDir "scripts\stop.ps1") -InstallDir $InstallDir

if ($cfg -and $cfg.wslDistro -and $cfg.wslBaseDir) {
    if ($RemoveWslState) {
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
    if (Test-Path $lnk) { Remove-Item -Force $lnk }
}
Write-Host "Uninstall actions finished. You may now remove $InstallDir if desired."
