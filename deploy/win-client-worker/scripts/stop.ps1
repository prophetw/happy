param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Continue"

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"

$pidFile = Join-Path $InstallDir "launcher.pid"
if (Test-Path $pidFile) {
    $lpid = (Get-Content -Raw $pidFile).Trim()
    if ($lpid -match '^\d+$') {
        $p = Get-Process -Id ([int]$lpid) -ErrorAction SilentlyContinue
        if ($p) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            Write-Host "Stopped Happy Web Launcher (PID $lpid)"
        }
    }
    Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
}

if (Test-Path $configPath) {
    $cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
    if ($cfg.wslDistro -and $cfg.wslStateDir) {
        $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
        $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
        $out = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh stop-worker $cfg.wslStateDir 2>&1
        Write-Host "WSL2 Worker: $out"
    }
}
