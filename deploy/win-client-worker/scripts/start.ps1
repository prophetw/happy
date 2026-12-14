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

$logsDir = Join-Path $InstallDir "logs"
New-Item -ItemType Directory -Path $logsDir -Force | Out-Null

function Resolve-NodeExe([string]$Root) {
    $bundled = Join-Path $Root "runtime-win\node.exe"
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    $sys = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($sys) { return $sys.Source }
    throw "No Windows node.exe found (neither bundled runtime-win\node.exe nor PATH)."
}

# Start local Web launcher if not already healthy
$healthUrl = "http://127.0.0.1:$($cfg.port)/api/local/health"
$running = $false
try {
    $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
    if ($resp.ok -and $resp.instanceName -eq $cfg.instanceName) { $running = $true }
} catch {}

$nodeExe = Resolve-NodeExe $InstallDir

if (-not $running) {
    $serverScript = Join-Path $InstallDir "launcher\server.mjs"
    $webDir = Join-Path $InstallDir "web"
    $stdoutLog = Join-Path $logsDir "launcher.out.log"
    $stderrLog = Join-Path $logsDir "launcher.err.log"
    $cmdLine = "`"$nodeExe`" `"$serverScript`" --config `"$configPath`" --web-dir `"$webDir`" --port $($cfg.port)"
    $launchedPid = $null
    try {
        # Detached Win32_Process launch avoids inheriting console/SSH stdout pipes while preserving caller env
        $envPairs = [string[]](Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" })
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
            ShowWindow           = [uint16]0
            EnvironmentVariables = $envPairs
        }
        $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine               = $cmdLine
            CurrentDirectory          = $InstallDir
            ProcessStartupInformation = $startup
        }
        if ($res.ReturnValue -eq 0 -and $res.ProcessId) {
            $launchedPid = [int]$res.ProcessId
        }
    } catch {}
    if (-not $launchedPid) {
        $proc = Start-Process -FilePath $nodeExe `
            -ArgumentList @($serverScript, "--config", $configPath, "--web-dir", $webDir, "--port", "$($cfg.port)") `
            -WorkingDirectory $InstallDir `
            -WindowStyle Hidden `
            -PassThru
        $launchedPid = $proc.Id
    }
    Set-Content -Path (Join-Path $InstallDir "launcher.pid") -Value $launchedPid -Encoding ASCII

    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        try {
            $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
            if ($resp.ok) { $running = $true; break }
        } catch {}
    }
    if (-not $running) {
        $errTail = if (Test-Path $stderrLog) { (Get-Content -Tail 20 $stderrLog -ErrorAction SilentlyContinue) -join " | " } else { "" }
        throw "Happy local Web launcher failed to start on port $($cfg.port) using $nodeExe. $errTail"
    }
    Write-Host "Started Happy Web Launcher (PID $launchedPid, mode=$runtimeMode, node=$nodeExe) at http://127.0.0.1:$($cfg.port)/"
} else {
    Write-Host "Happy Web Launcher already running (mode=$runtimeMode) at http://127.0.0.1:$($cfg.port)/"
}

if ($StartWorker) {
    if ($runtimeMode -eq "windows") {
        $wResp = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$($cfg.port)/api/local/worker/start" -TimeoutSec 25
        if (-not $wResp.ok) {
            throw "Failed to start Native Windows Worker: $($wResp.error)"
        }
        Write-Host "Windows Native Worker: $($wResp.output)"
    } else {
        $wslConfig = "/mnt/" + $configPath.Substring(0,1).ToLowerInvariant() + "/" + $configPath.Substring(3).Replace('\', '/')
        $wslOpsPath = Join-Path $InstallDir "scripts\wsl-ops.sh"
        $wslOpsSh = "/mnt/" + $wslOpsPath.Substring(0,1).ToLowerInvariant() + "/" + $wslOpsPath.Substring(3).Replace('\', '/')
        $caVal = if ($cfg.wslCaCertPath) { [string]$cfg.wslCaCertPath } else { "" }
        $wOut = & wsl.exe -d $cfg.wslDistro --exec /bin/bash $wslOpsSh start-worker $cfg.wslStateDir $cfg.wslRuntimeDir $wslConfig $caVal 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to start WSL2 Worker: $wOut"
        }
        Write-Host "WSL2 Worker: $wOut"
    }
}

if ($OpenBrowser) {
    $targetUrl = if ($cfg.remoteOrigin) { "http://127.0.0.1:$($cfg.port)/" } else { "http://127.0.0.1:$($cfg.port)/client-setup" }
    Start-Process $targetUrl | Out-Null
    Write-Host "Opened browser: $targetUrl"
}
