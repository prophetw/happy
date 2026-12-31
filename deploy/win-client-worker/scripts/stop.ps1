param(
    [string]$InstallDir = "",
    [switch]$LauncherOnly,
    [switch]$WorkerOnly,
    [switch]$PreserveWorkerIntent,
    [switch]$TasksConfirmed
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
. (Join-Path $PSScriptRoot 'acl-helpers.ps1')
if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$configPath = Join-Path $InstallDir 'config.json'
$cfg = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($LauncherOnly -and $WorkerOnly) { throw '不能同时指定 LauncherOnly 和 WorkerOnly。' }
if ($cfg.runtimeMode -eq 'windows') { Assert-HappyNativePaths $InstallDir $cfg }
elseif ($cfg.runtimeMode -ne 'wsl2') { throw '无法确认实例运行模式，已中止。' }

function Stop-VerifiedProcess($Entry) {
    $proc = Get-Process -Id $Entry.ProcessId -ErrorAction SilentlyContinue
    if (-not $proc) { return }
    # Hold the handle across revalidation. Never kill by PID file or process tree.
    $null = $proc.Handle
    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($Entry.ProcessId)"
    if (-not $current) { return }
    if ($current.CreationDate -ne $Entry.Created -or $current.ExecutablePath -ne $Entry.ExecutablePath -or
        $current.CommandLine -ne $Entry.CommandLine) { throw "进程身份已变化，已中止。PID $($Entry.ProcessId)" }
    $proc.Kill()
    if (-not $proc.WaitForExit(5000)) { throw "进程未退出，稍后重试。PID $($Entry.ProcessId)" }
}

$before = Inspect-HappyInstanceProcesses $InstallDir
if ($LauncherOnly -and $before.WorkerProcesses.Count) { throw '请先停止本实例的 Worker，再单独关闭启动器。' }
if (-not $LauncherOnly -and -not $TasksConfirmed -and (Test-HappyActiveTasks $InstallDir $before)) {
    if ($env:HAPPY_NON_INTERACTIVE -eq '1' -or (Read-Host '有活动任务，停止可能中断任务。建议等待完成。输入 YES 继续，回车取消') -cne 'YES') {
        throw '[ACTIVE_TASKS_RUNNING] 已取消，请等任务完成后再试。'
    }
}
# Fence pending auto-starts before asking the Worker to release its lock.
# On Windows killing the launcher first can also terminate its child Worker.
if (-not $LauncherOnly -and (-not $PreserveWorkerIntent -or -not $WorkerOnly)) {
    Set-LauncherIntentState $InstallDir 'stopped' 'stop.ps1'
}
$daemonPort = Get-HappyDaemonPort $InstallDir $before.WorkerProcesses.ProcessId
if (-not $LauncherOnly -and $cfg.runtimeMode -eq 'wsl2') {
    # Existing optional WSL mode only. Never infer a distro from a native config.
    if (-not $cfg.wslDistro -or -not $cfg.wslStateDir) { throw 'WSL2 实例配置不完整。' }
    $ops = "/mnt/" + $InstallDir.Substring(0,1).ToLowerInvariant() + "/" + $InstallDir.Substring(3).Replace('\','/') + "/scripts/wsl-ops.sh"
    & wsl.exe -d $cfg.wslDistro --exec /bin/bash $ops stop-worker $cfg.wslStateDir
    if ($LASTEXITCODE -ne 0) { throw 'WSL2 Worker 未停止。' }
} elseif (-not $LauncherOnly) {
    $workers = $before.WorkerProcesses
    if ($daemonPort) {
        try {
            Invoke-RestMethod -Method Post -ContentType "application/json" -Body "{}" -MaximumRedirection 0 -Uri "http://127.0.0.1:$daemonPort/stop" -TimeoutSec 4 | Out-Null
        } catch { Write-Host "Worker 退出请求未收到回复，将核对进程。$($_.Exception.Message)" }
    }
    foreach ($entry in $workers) {
        $proc = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
        if ($proc -and -not $proc.WaitForExit($(if ($daemonPort) { 25000 } else { 1500 }))) {
            Write-Host "Worker 未及时退出，仅结束已核实的本机 Worker（PID $($entry.ProcessId)）。"
            Stop-VerifiedProcess $entry
        }
    }
    # Normal shutdown releases both lock and daemon state. Leave stale locks
    # to the CLI ownership guard, never unlink a PID-only lock here.
    $lockPath = "$InstallDir\state\happy\daemon.state.json.lock"
    if ($workers.Count -and [IO.File]::Exists($lockPath)) {
        Write-Host 'Worker 锁尚未释放，请等待进程退出后再启动。'
    }
    # A 62249c8 upgrade has no standalone stop-dots command. Its running host
    # handles graceful shutdown; refuse the upgrade if any producer remains.
    if ($PSScriptRoot -eq "$InstallDir\scripts" -and (Test-Path -LiteralPath "$InstallDir\state\dots")) {
        & "$InstallDir\runtime-win\node.exe" --disable-warning=ExperimentalWarning "$InstallDir\worker-win\worker-bootstrap.mjs" stop-dots --config $configPath
        if ($LASTEXITCODE -ne 0) { throw "Dot 停止未确认（退出码 $LASTEXITCODE），请查看 logs\worker.log 后重试。" }
    }
}
if (-not $WorkerOnly) {
    foreach ($entry in $before.LauncherProcesses) { Stop-VerifiedProcess $entry }
    $hint = Join-Path $InstallDir 'launcher.pid'
    if (Test-Path -LiteralPath $hint -PathType Leaf) { [IO.File]::Delete($hint) }
}
$after = Inspect-HappyInstanceProcesses $InstallDir
if ((-not $WorkerOnly -and $after.LauncherProcesses.Count) -or
    (-not $LauncherOnly -and ($after.WorkerProcesses.Count -or $after.HostedDotProcesses.Count))) {
    throw '本实例仍有启动器、Worker 或 Dot 在运行。请检查 logs 后重试，未清除数据。'
}
if (-not $LauncherOnly -and $cfg.runtimeMode -eq 'windows') {
    foreach ($name in 'worker.pid','worker.proc.json') { [IO.File]::Delete("$InstallDir\state\$name") }
}
$ports = @()
if (-not $WorkerOnly) { $ports += [int]$cfg.port }
if ($daemonPort -and -not $LauncherOnly) { $ports += $daemonPort }
foreach ($port in $ports) {
    $deadline = (Get-Date).AddSeconds(6)
    do {
        $info = Get-LoopbackPortOwnerInfo $port
        if (-not $info.inUse) { break }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    if ($info.inUse) { throw "[PORT_CONFLICT] 端口 $port 仍被占用（PID $($info.pid)），未结束其他进程。检查端口后重试。" }
}
if ($after.ActiveTaskProcesses.Count) { Write-Host '已保留独立运行的任务。' }
if ((-not $WorkerOnly -and $before.LauncherProcesses.Count) -or
    (-not $LauncherOnly -and ($before.WorkerProcesses.Count -or $before.HostedDotProcesses.Count))) {
    Write-Host 'STOPPED 已停止所选本机服务。'
} else { Write-Host 'ALREADY_STOPPED 所选本机服务已经停止。' }
exit 0
