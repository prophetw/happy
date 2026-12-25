param(
    [string]$InstallDir = "",
    [switch]$LauncherOnly,
    [switch]$WorkerOnly,
    [switch]$PreserveWorkerIntent
)

$ErrorActionPreference = "Continue"

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

$stopLauncher = (-not $WorkerOnly)
$stopWorker = (-not $LauncherOnly)

if ($stopLauncher) {
    $stoppedPids = New-Object System.Collections.Generic.List[int]
    $launchers = @(Find-HappyInstanceLaunchers $InstallDir)
    foreach ($lp in $launchers) {
        try {
            Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue
            $stoppedPids.Add($lp.ProcessId)
        } catch {}
    }
    $pidFile = Join-Path $InstallDir "launcher.pid"
    if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
        $lpid = (Get-Content -Raw $pidFile -ErrorAction SilentlyContinue)
        if ($lpid -and $lpid.Trim() -match '^\d+$') {
            $idNum = [int]$lpid.Trim()
            if (-not $stoppedPids.Contains($idNum)) {
                $p = Get-Process -Id $idNum -ErrorAction SilentlyContinue
                if ($p -and $p.ProcessName -ieq "node") {
                    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
                    $stoppedPids.Add($p.Id)
                }
            }
        }
        Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
    }
    if ($stoppedPids.Count -gt 0) {
        Write-Host "Stopped Happy Web Launcher (PID $($stoppedPids -join ', '))"
    } else {
        Write-Host "Happy Web Launcher: ALREADY_STOPPED"
    }
}

if ($stopWorker -and (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    $cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
    $runtimeMode = "windows"
    if ($cfg.runtimeMode -eq "wsl2") {
        $runtimeMode = "wsl2"
    } elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
        $runtimeMode = "wsl2"
    }

    if (-not $PreserveWorkerIntent) {
        try { Set-LauncherIntentState $InstallDir "stopped" "stop.ps1" } catch {}
    }

    if ($runtimeMode -eq "windows") {
        $nodeExe = Join-Path $InstallDir "runtime-win\node.exe"
        $bootScript = Join-Path $InstallDir "worker-win\worker-bootstrap.mjs"
        if ((Test-Path -LiteralPath $nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $bootScript -PathType Leaf)) {
            $out = (& $nodeExe $bootScript stop-worker --config $configPath 2>&1 | Out-String).Trim()
            Write-Host "Windows Native Worker: $out"
        } else {
            Write-Host "Windows Native Worker: runtime missing, nothing to stop"
        }

        # Verify zero instance-owned Worker or Hosted Dot residue remains; preserve detached coding tasks.
        $remaining = Inspect-HappyInstanceProcesses $InstallDir
        if ($remaining.HostedDotRoots.Count -gt 0) {
            foreach ($hd in $remaining.HostedDotRoots) {
                try { & taskkill.exe /PID $hd.ProcessId /T /F 2>&1 | Out-Null } catch {}
            }
            Start-Sleep -Milliseconds 400
            $remaining = Inspect-HappyInstanceProcesses $InstallDir
        }
        if ($remaining.HostedDotProcesses.Count -gt 0) {
            foreach ($hp in $remaining.HostedDotProcesses) {
                try { Stop-Process -Id $hp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
            }
            Start-Sleep -Milliseconds 300
            $remaining = Inspect-HappyInstanceProcesses $InstallDir
        }
        if ($remaining.ActiveTaskProcesses.Count -gt 0) {
            Write-Host "Preserved $($remaining.ActiveTaskProcesses.Count) active detached task process(es) (PID: $(($remaining.ActiveTaskProcesses | ForEach-Object { $_.ProcessId }) -join ', '))"
        }
    } elseif ($cfg.wslDistro -and $cfg.wslStateDir) {
        $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
        $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
        $out = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh stop-worker $cfg.wslStateDir 2>&1
        Write-Host "WSL2 Worker: $out"
    }
}
