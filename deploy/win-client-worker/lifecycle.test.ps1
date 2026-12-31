# Run with Windows PowerShell 5.1. Only touches a unique disposable installation.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ("Happy lifecycle " + [guid]::NewGuid().ToString('N'))
$env:HAPPY_NON_INTERACTIVE = '1'
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
try {
    foreach ($dir in 'state\happy','scripts','worker-win','runtime-win','launcher','workspace') {
        [void][IO.Directory]::CreateDirectory("$root\$dir")
    }
    Copy-Item "$PSScriptRoot\scripts\*.ps1" "$root\scripts"
    $port = $listener.LocalEndpoint.Port
    $cfg = @{ runtimeMode='windows'; instanceName='unit'; port=$port; windowsProjectDir="$root\workspace"
        windowsRuntimeDir="$root\runtime-win"; windowsWorkerDir="$root\worker-win"; windowsStateDir="$root\state" }
    $cfg | ConvertTo-Json | Set-Content "$root\config.json" -Encoding UTF8
    '0.5.0-win-native+test' | Set-Content "$root\VERSION"
    'keep' | Set-Content "$root\workspace\keep.txt"
    'keep' | Set-Content "$root\worker-win\user.txt"
    'keep' | Set-Content "$root\state\happy\access.key"
    $PID | Set-Content "$root\launcher.pid"
    $PID | Set-Content "$root\state\worker.pid"
    @{pid=$PID;httpPort=$port} | ConvertTo-Json | Set-Content "$root\state\happy\daemon.state.json"
    . "$root\scripts\acl-helpers.ps1"
    $s = Inspect-HappyInstanceProcesses $root
    if ($s.WorkerProcesses.Count -or $s.LauncherProcesses.Count) { throw 'stale PID accepted' }
    $s.ActiveTaskProcesses = @($PID)
    if (-not (Test-HappyActiveTasks $root $s)) { throw 'active task missed' }
    $blocked = $false
    try { Assert-HappyProgramDirs $root "$root\worker-win\user" } catch { $blocked = $_ -like '*WORKSPACE_OVERLAP*' }
    if (-not $blocked) { throw 'workspace overlap' }

    function Test-Command($Name, $Options, $Expected) {
        $p = Start-Process powershell.exe -NoNewWindow -Wait -PassThru -ArgumentList @(
            '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"{0}\scripts\{1}.ps1"' -f $root,$Name),$Options
        ) -RedirectStandardOutput "$root\out" -RedirectStandardError "$root\err"
        $err = Get-Content "$root\err" -Raw
        if ($p.ExitCode -ne $Expected -or ($Expected -eq 0 -and $err)) { throw "Unexpected $Name exit $($p.ExitCode) / $err" }
    }
    Test-Command 'restart' '-TasksConfirmed' 1
    if ($listener.Pending() -or -not ((Get-Content "$root\err" -Raw) -match 'PORT_CONFLICT')) { throw 'foreign listener touched' }
    $listener.Stop()
    Test-Command 'stop' '-TasksConfirmed' 0
    if ((Get-Content "$root\out" -Raw) -notmatch 'ALREADY_STOPPED') { throw 'repeat stop' }
    Test-Command 'uninstall' '-NonInteractive' 1
    if (-not (Test-Path "$root\scripts\uninstall.ps1")) { throw 'missing confirmation' }
    $files = @('worker-win/worker-bootstrap.mjs') + @(Get-ChildItem "$root\scripts" | ForEach-Object { 'scripts/' + $_.Name })
    ($files + 'worker-win/../workspace/keep.txt') | Set-Content "$root\program-files.txt" -Encoding UTF8
    Test-Command 'uninstall' '-Confirmed' 1
    $files | Set-Content "$root\program-files.txt" -Encoding UTF8
    $dist = "$root\worker-win\packages\happy-cli\dist"
    [void][IO.Directory]::CreateDirectory($dist)
    $checks = foreach ($name in 'old-12345678.mjs','edited-12345678.cjs','current-12345678.mjs') {
        'old' | Set-Content "$dist\$name"
        (Get-FileHash "$dist\$name").Hash + '  ' + $name
    }
    $checks | Set-Content "$root\legacy.txt"
    'modified' | Set-Content "$dist\edited-12345678.cjs"
    'worker-win/packages/happy-cli/dist/current-12345678.mjs' | Add-Content "$root\program-files.txt" -Encoding UTF8
    Remove-HappyLegacyChunks $root "$root\legacy.txt"
    if ([IO.File]::Exists("$dist\old-12345678.mjs") -or ![IO.File]::Exists("$dist\edited-12345678.cjs") -or
        ![IO.File]::Exists("$dist\current-12345678.mjs")) { throw 'legacy migration' }
    [void][IO.Directory]::CreateDirectory("$root\worker-win\empty\leaf")
    'worker-win/empty/leaf/' | Add-Content "$root\program-files.txt" -Encoding UTF8
    # Execute the exact installed wrapper, including the self-deletion case.
    $source = Get-Content "$PSScriptRoot\scripts\install.ps1" -Encoding UTF8 -Raw
    $cmd = ($source -split '(?m)^\$uninstallCmd = @''\r?\n')[1].Split("'")[0]
    $cmd | Set-Content "$root\Uninstall-Happy.cmd" -Encoding ASCII
    foreach ($option in '-NonInteractive','-Confirmed') {
        $p = Start-Process $env:ComSpec -WorkingDirectory $root -Wait -PassThru -NoNewWindow -ArgumentList ('/d /c ""{0}\Uninstall-Happy.cmd" {1}"' -f $root,$option) -RedirectStandardOutput "$root\out" -RedirectStandardError "$root\err"
        if ($p.ExitCode -ne [int]($option -eq '-NonInteractive') -or ($p.ExitCode -eq 0 -and (Get-Item "$root\err").Length)) {
            throw "Unexpected uninstall $option exit $($p.ExitCode) $(Get-Content "$root\err" -Raw)"
        }
    }
    if (Test-Path "$root\worker-win\empty") { throw 'empty program directory remains' }
    foreach ($path in 'workspace\keep.txt','worker-win\user.txt','state\happy\access.key','config.json') {
        if (-not (Test-Path "$root\$path")) { throw "removed $path" }
    }
    if (Test-Path "$root\scripts") { throw 'scripts left behind' }
    Write-Host 'Lifecycle isolation checks passed'
} finally {
    $listener.Stop()
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
