param(
    [string]$InstallDir = "",
    [switch]$KeepState,
    [switch]$NonInteractive,
    [switch]$Confirmed,
    [switch]$ShowResult
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
. (Join-Path $PSScriptRoot 'acl-helpers.ps1')

function Remove-LocalClient {
    $root = Split-Path -Parent $PSScriptRoot
    if ($InstallDir -and [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') -ne $root) { throw '请从目标实例的安装目录运行卸载。' }
    $cfg = Get-Content -LiteralPath "$root\config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-HappyNativePaths $root $cfg
    if ($cfg.instanceName -notmatch '^[a-z0-9._-]+$' -or
        (Get-Content -LiteralPath "$root\VERSION" -TotalCount 1) -notmatch '^\d+\.\d+\.\d+-win-native\+') {
        throw '不能核实本机实例和版本，已中止。'
    }
    $instance = $cfg.instanceName
    Write-Host "卸载 Happy（$instance） $root"
    Write-Host '将停止此实例、退出客户端，移除程序、自启动及快捷方式。保留配置、身份、会话和工作区。'
    if (-not $Confirmed) {
        if ($NonInteractive -or $env:HAPPY_NON_INTERACTIVE -eq '1') { throw '需要明确确认卸载。' }
        if ((Read-Host '输入 YES 确认卸载，回车取消') -cne 'YES') { Write-Host '已取消，未做改动。'; return }
    }
    Assert-HappyProgramDirs $root $cfg.windowsProjectDir
    $manifest = "$root\program-files.txt"
    $files = [IO.File]::ReadAllLines($manifest)
    if ('scripts/uninstall.ps1' -notin $files -or 'worker-win/worker-bootstrap.mjs' -notin $files) {
        throw '程序清单不完整。'
    }
    foreach ($file in $files) {
        if ($file -notmatch '^(scripts|launcher|runtime-win|worker-win)/' -or
            $file -match '[:\\]|(^|/)\.{1,2}(/|$)|//|[ .](/|$)') { throw "程序清单路径无效 $file" }
    }
    $before = Inspect-HappyInstanceProcesses $root
    if ((Test-HappyActiveTasks $root $before) -or $before.OtherDirProcesses.Count) {
        throw '[UNINSTALL_BLOCKED_ACTIVE_TASK] 有活动任务或程序占用。请等待任务完成并关闭占用程序后重试。'
    }
    Write-Host '正在停止服务并等待文件释放…'
    & "$PSScriptRoot\stop.ps1" -InstallDir $root
    if ($LASTEXITCODE -ne 0) { throw '未能停止本机服务。' }
    if ($before.DesktopProcesses.Count -and -not (Stop-HappyInstanceDesktopGracefully $root 10)) {
        throw '桌面客户端仍在运行，请从托盘退出后重试。'
    }
    $after = Inspect-HappyInstanceProcesses $root
    if ($after.DesktopProcesses.Count + $after.WorkerProcesses.Count + $after.LauncherProcesses.Count +
        $after.ActiveTaskProcesses.Count + $after.OtherDirProcesses.Count + $after.HostedDotProcesses.Count) {
        throw '仍有任务或程序运行，请等待退出后重试。'
    }

    # Same instance names may exist at unrelated paths. Require the exact launch command.
    $run = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run', $true)
    if ($run) {
        try {
            $key = "HappyDesktop_$instance"
            $expected = '"{0}\HappyDesktop.exe" --install-dir "{0}" --start-hidden' -f $root
            if ($run.GetValue($key) -eq $expected) { $run.DeleteValue($key) }
        } finally { $run.Dispose() }
    }
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ($desktop) {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($name in 'Happy Client','Happy 本机配置','Happy 本机服务管理') {
            $link = Join-Path $desktop "$name ($instance).lnk"
            if (-not [IO.File]::Exists($link)) { continue }
            $shortcut = $shell.CreateShortcut($link)
            if ($shortcut.WorkingDirectory -eq $root -and $shortcut.TargetPath -in @(
                "$root\HappyDesktop.exe","$root\Open-Happy-Web.cmd","$root\Open-Happy-Console.cmd")) {
                [IO.File]::Delete($link)
            }
        }
    }

    # Delete only files shipped by this installation. Keep the recovery scripts
    # until binaries are unlocked. Never traverse state, logs or the workspace.
    $dirs = [Collections.Generic.HashSet[string]]::new()
    foreach ($file in $files) {
        if ($file -like 'scripts/*') { continue }
        $path = "$root\" + $file.Replace('/','\')
        $dir = [IO.Path]::GetDirectoryName($path)
        if ([IO.Directory]::Exists($dir)) {
            if (-not $file.EndsWith('/')) { [IO.File]::Delete($path) }
            while ($dir -ne $root -and $dirs.Add($dir)) { $dir = [IO.Path]::GetDirectoryName($dir) }
        }
    }
    [IO.File]::Delete("$root\HappyDesktop.exe")
    foreach ($name in 'Start-Happy','Stop-Happy','Restart-Happy','Status-Happy','Open-Happy-Web','Open-Happy-Console',
        'Repair-Happy','Uninstall-Happy','happy','本机服务管理','查看服务状态','启动服务','停止服务','重启服务','卸载客户端') {
        [IO.File]::Delete("$root\$name.cmd")
    }
    foreach ($file in $files) {
        if ($file -like 'scripts/*') { [IO.File]::Delete("$root\$file") }
    }
    [void]$dirs.Add($PSScriptRoot)
    foreach ($dir in ($dirs | Sort-Object -Descending)) {
        if (-not [IO.Directory]::GetFileSystemEntries($dir).Length) { [IO.Directory]::Delete($dir) }
    }
    foreach ($name in 'VERSION','README-WINDOWS.md','defaults.json','program-files.txt') { [IO.File]::Delete("$root\$name") }
    Write-Host "卸载完成。数据保留在 $root 及原工作区。重新安装到同一目录即可恢复。"
}

$code = 0
try { Remove-LocalClient } catch {
    [Console]::Error.WriteLine("卸载未完成。$($_.Exception.Message) 请关闭占用程序，重试或原目录覆盖安装。")
    $code = 1
}
if ($ShowResult) { Read-Host '按回车关闭卸载窗口' | Out-Null }
exit $code
