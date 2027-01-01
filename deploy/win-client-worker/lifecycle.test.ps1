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
    @('0.5.0-win-native+abc012345678','BuildNumber 4473') | Set-Content "$root\VERSION"
    'keep' | Set-Content "$root\workspace\keep.txt"
    'keep' | Set-Content "$root\worker-win\user.txt"
    'keep' | Set-Content "$root\state\happy\access.key"
    $PID | Set-Content "$root\launcher.pid"
    $PID | Set-Content "$root\state\worker.pid"
    @{pid=$PID;httpPort=$port} | ConvertTo-Json | Set-Content "$root\state\happy\daemon.state.json"
    . "$root\scripts\acl-helpers.ps1"
    if ((Get-HappyShortcutName 'default') -ne 'Happy.lnk' -or (Get-HappyShortcutName 'other') -ne 'Happy (other).lnk') {
        throw 'shortcut names'
    }
    if ((Get-HappyUninstallKey $root) -eq (Get-HappyUninstallKey "$root-other")) { throw 'uninstall key collision' }
    $fixture = "$root\fixture"
    [void][IO.Directory]::CreateDirectory($fixture)
    'untampered' | Set-Content "$fixture\VERSION"
    ((Get-FileHash "$fixture\VERSION").Hash + '  VERSION') | Set-Content "$fixture\SHA256SUMS" -Encoding ASCII
    'tampered' | Set-Content "$fixture\VERSION"
    $rejected = $false
    try { Assert-HappyPayload $fixture } catch { $rejected = $_ -like '*integrity check failed*' }
    if (!$rejected) { throw 'accepted damaged payload' }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($name in 'Happy','Happy Client (default)','Happy 本机配置 (default)','Happy 本机服务管理 (default)') {
        $link = $shell.CreateShortcut("$root\$name.lnk")
        $link.TargetPath = if ($name -eq 'Happy') { "$root\other\HappyDesktop.exe" } else { "$root\HappyDesktop.exe" }
        $link.Save()
    }
    Remove-HappyShortcuts $root $root 'default'
    if (@(Get-ChildItem $root -Filter '*.lnk').Count -ne 1 -or -not (Test-Path "$root\Happy.lnk")) { throw 'shortcut isolation' }
    $s = Inspect-HappyInstanceProcesses $root
    if ($s.WorkerProcesses.Count -or $s.LauncherProcesses.Count) { throw 'stale PID accepted' }
    $queued = @{ WorkerProcesses = @(@{ProcessId=$PID + 1}); ActiveTaskProcesses = @() }
    @{pid=$PID + 1; inFlightCount=1; executions=@{}} | ConvertTo-Json | Set-Content "$root\state\dot-status.json"
    if (-not (Test-HappyActiveTasks $root $queued)) { throw 'queued task without session missed' }
    @{pid=$PID + 1; inFlightCount=0; executions=@{}} | ConvertTo-Json | Set-Content "$root\state\dot-status.json"
    if (Test-HappyActiveTasks $root $queued) { throw 'completed task counted' }
    Remove-Item -LiteralPath "$root\state\dot-status.json"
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
    if (Test-Path "$root\launcher-state.json") { throw 'stop must not persist intent' }
    # Cover an Inno upgrade: the calling script and running installation differ.
    [void][IO.Directory]::CreateDirectory("$root\state\dots")
    'worker-win/worker-bootstrap.mjs' | Set-Content "$root\program-files.txt"
    Copy-Item -LiteralPath (& node.exe -p process.execPath) -Destination "$root\runtime-win\node.exe"
    @'
import { writeFileSync } from 'node:fs';
if (process.argv[2] !== 'stop-dots' || process.argv[3] !== '--config') process.exit(1);
writeFileSync(process.argv[4] + '.stopped', 'done');
'@ | Set-Content "$root\worker-win\worker-bootstrap.mjs" -Encoding ASCII
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PSScriptRoot\scripts\stop.ps1" -InstallDir $root | Out-Null
    if ($LASTEXITCODE -or !(Test-Path "$root\config.json.stopped")) { throw 'upgrade skipped Dot shutdown' }
    [IO.Directory]::Delete("$root\state\dots")
    [IO.File]::Delete("$root\runtime-win\node.exe")
    foreach ($folder in 'desktop-webview','logs') {
        [void][IO.Directory]::CreateDirectory("$root\$folder")
        'keep' | Set-Content "$root\$folder\keep.txt"
    }
    $stale = 'launcher-state.json','worker-registration.json','worker-status.json','worker-enrollment.json','launcher.pid'
    foreach ($file in $stale) { 'stale' | Set-Content "$root\$file" }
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
    foreach ($dir in 'packages','node_modules') {
        $agent = "$root\worker-win\$dir\happy-agent\dist"
        [void][IO.Directory]::CreateDirectory($agent)
        'old' | Set-Content "$agent\chunk-12345678.d.mts"
    }
    ((Get-FileHash "$agent\chunk-12345678.d.mts").Hash + '  happy-agent/chunk-12345678.d.mts') | Add-Content "$root\legacy.txt"
    'modified' | Set-Content "$dist\edited-12345678.cjs"
    'worker-win/packages/happy-cli/dist/current-12345678.mjs' | Add-Content "$root\program-files.txt" -Encoding UTF8
    Remove-HappyLegacyChunks $root "$root\legacy.txt"
    if (Test-Path "$root\worker-win\*\happy-agent\dist\chunk-12345678.d.mts") { throw 'legacy agent migration' }
    if ([IO.File]::Exists("$dist\old-12345678.mjs") -or ![IO.File]::Exists("$dist\edited-12345678.cjs") -or
        ![IO.File]::Exists("$dist\current-12345678.mjs")) { throw 'legacy migration' }
    [void][IO.Directory]::CreateDirectory("$root\worker-win\empty\leaf")
    'worker-win/empty/leaf/' | Add-Content "$root\program-files.txt" -Encoding UTF8
    # Execute the exact installed wrapper, including the self-deletion case.
    $source = Get-Content "$PSScriptRoot\scripts\install.ps1" -Encoding UTF8 -Raw
    $cmd = ($source -split '(?m)^\$uninstallCmd = @''\r?\n')[1].Split("'")[0]
    $cmd | Set-Content "$root\卸载客户端.cmd" -Encoding ASCII
    foreach ($option in '-NonInteractive','-Confirmed') {
        $p = Start-Process $env:ComSpec -WorkingDirectory $root -Wait -PassThru -NoNewWindow -ArgumentList ('/d /c ""{0}\卸载客户端.cmd" {1}"' -f $root,$option) -RedirectStandardOutput "$root\out" -RedirectStandardError "$root\err"
        if ($p.ExitCode -ne [int]($option -eq '-NonInteractive') -or ($p.ExitCode -eq 0 -and (Get-Item "$root\err").Length)) {
            throw "Unexpected uninstall $option exit $($p.ExitCode) $(Get-Content "$root\err" -Raw)"
        }
    }
    if (Test-Path "$root\worker-win\empty") { throw 'empty program directory remains' }
    foreach ($path in 'logs\keep.txt','desktop-webview\keep.txt','workspace\keep.txt','worker-win\user.txt','state\happy\access.key','config.json') {
        if (-not (Test-Path "$root\$path")) { throw "removed $path" }
    }
    if (Test-Path "$root\scripts") { throw 'scripts left behind' }
    foreach ($file in $stale) { if (Test-Path "$root\$file") { throw "left stale $file" } }
    Write-Host 'Lifecycle isolation checks passed'
} finally {
    $listener.Stop()
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
