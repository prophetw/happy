param(
    [string]$InstallDir = "",
    [switch]$OpenBrowser,
    [switch]$OpenConsole,
    [switch]$StartWorker,
    [switch]$LauncherOnly,
    [switch]$ResumePaired
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "Missing config.json in $InstallDir. Run Install-Happy-Windows.cmd first or check InstallDir."
}

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

if ($runtimeMode -eq 'windows') { Assert-HappyNativePaths $InstallDir $cfg }
$logsDir = Join-Path $InstallDir "logs"
New-Item -ItemType Directory -Path $logsDir -Force | Out-Null

function Resolve-NodeExe([string]$Root) {
    $bundled = Join-Path $Root "runtime-win\node.exe"
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    $sys = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($sys) { return $sys.Source }
    throw "No Windows node.exe found (neither bundled runtime-win\node.exe nor PATH)."
}

function Test-HealthyInstanceLauncher([int]$Port, [string]$InstanceName, [string]$ExpectedInstallDir) {
    $healthUrl = "http://127.0.0.1:$Port/api/local/health"
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if (-not $resp -or -not $resp.ok) {
            return [PSCustomObject]@{ match = $false; otherHappy = $false; info = $null }
        }
        $sameInstance = ($resp.instanceName -eq $InstanceName)
        $sameDir = $false
        if ($resp.installDir) {
            $normResp = [System.IO.Path]::GetFullPath([string]$resp.installDir).TrimEnd('\')
            $normExp = [System.IO.Path]::GetFullPath($ExpectedInstallDir).TrimEnd('\')
            $sameDir = $normResp.Equals($normExp, [System.StringComparison]::OrdinalIgnoreCase)
        }
        if ($sameInstance -and $sameDir -and $resp.service -eq 'happy-windows-client-launcher' -and $resp.pid -in (Find-HappyInstanceLaunchers $ExpectedInstallDir).ProcessId) {
            return [PSCustomObject]@{ match = $true; otherHappy = $false; info = $resp }
        }
        return [PSCustomObject]@{ match = $false; otherHappy = $true; info = $resp }
    } catch {
        return [PSCustomObject]@{ match = $false; otherHappy = $false; info = $null }
    }
}

$port = [int]$cfg.port
$nodeExe = Resolve-NodeExe $InstallDir
$launcherLog = Join-Path $logsDir "launcher.log"

# 1. Check whether THIS instance's Web Launcher is already running or starting
$healthCheck = Test-HealthyInstanceLauncher $port ([string]$cfg.instanceName) $InstallDir
$running = [bool]$healthCheck.match

if (-not $running) {
    $existingLaunchers = @(Find-HappyInstanceLaunchers $InstallDir)
    if ($existingLaunchers.Count -gt 0) {
        # Another start invocation for THIS same instance is already booting; wait before spawning a duplicate.
        $waitExisting = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $waitExisting) {
            Start-Sleep -Milliseconds 250
            $hc = Test-HealthyInstanceLauncher $port ([string]$cfg.instanceName) $InstallDir
            if ($hc.match) { $running = $true; $healthCheck = $hc; break }
            if (@(Find-HappyInstanceLaunchers $InstallDir).Count -eq 0) { break }
        }
    }
}

if (-not $running) {
    if ($healthCheck.otherHappy) {
        $otherName = if ($healthCheck.info.instanceName) { $healthCheck.info.instanceName } else { "unknown" }
        $otherDir = if ($healthCheck.info.installDir) { $healthCheck.info.installDir } else { "<unknown>" }
        throw "[PORT_CONFLICT] Port $port is already served by another Happy instance ('$otherName' at '$otherDir'). Stop that instance or change 'port' in '$configPath'."
    }
    $portOwner = Get-LoopbackPortOwnerInfo $port
    if ($portOwner.inUse) {
        $ownerDesc = if ($portOwner.pid) { "PID $($portOwner.pid) ($($portOwner.processName))" } else { "another local process" }
        throw "[PORT_CONFLICT] Local loopback port $port is already occupied by $ownerDesc. Free port $port or change 'port' in '$configPath', then run 重启服务.cmd."
    }

    $serverScript = Join-Path $InstallDir "launcher\server.mjs"
    if (-not (Test-Path -LiteralPath $serverScript -PathType Leaf)) {
        throw "Missing launcher script at '$serverScript'. Please reinstall or repair this instance."
    }
    $cmdLine = "`"$nodeExe`" `"$serverScript`" --config `"$configPath`" --port $port --log-file `"$launcherLog`""
    $launchedPid = $null
    try {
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
            -ArgumentList @(('"'+$serverScript+'"'), "--config", ('"'+$configPath+'"'), "--port", "$port", "--log-file", ('"'+$launcherLog+'"')) `
            -WorkingDirectory $InstallDir `
            -WindowStyle Hidden `
            -PassThru
        $launchedPid = $proc.Id
    }
    Set-Content -Path (Join-Path $InstallDir "launcher.pid") -Value $launchedPid -Encoding ASCII

    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
        $hc = Test-HealthyInstanceLauncher $port ([string]$cfg.instanceName) $InstallDir
        if ($hc.match) { $running = $true; break }
        $procStillAlive = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
        if (-not $procStillAlive) { break }
    }
    if (-not $running) {
        $errTail = if (Test-Path -LiteralPath $launcherLog -PathType Leaf) {
            (Get-Content -Tail 20 $launcherLog -ErrorAction SilentlyContinue) -join " | "
        } else { "" }
        throw "Happy local Web Launcher failed to start on http://127.0.0.1:$port/ using $nodeExe. Check '$launcherLog' or run scripts\Repair-Happy.cmd. $errTail"
    }
    Write-Host "Started Happy Web Launcher (PID $launchedPid, mode=$runtimeMode)"
} else {
    Write-Host "Happy Web Launcher already running (mode=$runtimeMode)"
}

# 2. Always resume a paired Worker, including when reusing a live launcher.
$isPaired = $false
if ($runtimeMode -eq "windows") {
    $stateDir = if ($cfg.windowsStateDir) { [string]$cfg.windowsStateDir } else { Join-Path $InstallDir "state" }
    $ownerPath = Join-Path $stateDir "owner.json"
    $accessPath = Join-Path $stateDir "happy\access.key"
    if ((Test-Path -LiteralPath $ownerPath -PathType Leaf) -and (Test-Path -LiteralPath $accessPath -PathType Leaf)) {
        $isPaired = $true
    }
} else {
    $statusFile = Join-Path $InstallDir "worker-status.json"
    if (Test-Path -LiteralPath $statusFile -PathType Leaf) {
        try {
            $stObj = Get-Content -Raw -Encoding UTF8 $statusFile | ConvertFrom-Json
            if ($stObj -and $stObj.paired) { $isPaired = $true }
        } catch {}
    }
}

if (-not $LauncherOnly -and ($StartWorker -or $isPaired)) {
    try {
        if ($runtimeMode -eq "windows") {
            $wResp = Invoke-RestMethod -Method Post -ContentType "application/json" -Body "{}" -MaximumRedirection 0 -Uri "http://127.0.0.1:$port/api/local/worker/start" -TimeoutSec 25
            if (-not $wResp.ok) {
                throw "Failed to start Native Windows Worker: $($wResp.error)"
            }
            # Cold Windows starts can take over 20s before the daemon connects.
            # Stop waiting as soon as Relay connects or the verified Worker exits.
            $deadline = (Get-Date).AddSeconds(45)
            $ready = $false
            do {
                $workers = (Inspect-HappyInstanceProcesses $InstallDir).WorkerProcesses
                $daemon = Get-HappyDaemonPort $InstallDir $workers.ProcessId
                if ($daemon) {
                    try {
                        $status = Invoke-RestMethod -Method Post -ContentType "application/json" -Body "{}" -MaximumRedirection 0 -Uri "http://127.0.0.1:$daemon/status" -TimeoutSec 2
                        if ($status.connected) { $ready = $true; break }
                    } catch {}
                }
                if (-not $workers.Count) { break }
                Start-Sleep -Milliseconds 500
            } while ((Get-Date) -lt $deadline)
            if (-not $ready) { throw 'Worker 未确认上线。检查网络、配对及 logs\worker.log 后重试。' }
            Write-Host "本机服务已就绪，Worker 已连接 Relay（PID $($workers.ProcessId)）。"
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
    } catch {
        if ($runtimeMode -eq "windows" -or $StartWorker -or $ResumePaired) {
            throw
        } else {
            Write-Warning "Web Launcher is running, but auto-starting paired Worker failed: $($_.Exception.Message)"
            Write-Warning "Run scripts\Repair-Happy.cmd to inspect/recover without reinstalling."
        }
    }
}

if ($ResumePaired -and -not $isPaired) { Write-Host '本机启动器已就绪。请打开 Happy 完成配对。' }
if ($OpenConsole) {
    $consoleUrl = "http://127.0.0.1:$port/client-setup"
    Start-Process $consoleUrl | Out-Null
    Write-Host "Opened local console: $consoleUrl"
} elseif ($OpenBrowser) {
    $targetUrl = "http://127.0.0.1:$port/"
    Start-Process $targetUrl | Out-Null
    Write-Host "Opened browser: $targetUrl"
}
