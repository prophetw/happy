# Shared NTFS private state ACL, process inspection, and shortcut helpers
# Used by install.ps1, repair.ps1, start.ps1, stop.ps1, restart.ps1, status.ps1

function Test-IsReparsePoint([System.IO.FileSystemInfo]$Item) {
    if ($null -eq $Item) { return $false }
    return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-CurrentWindowsUserSidString {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if (-not $sid) {
        throw "Could not resolve current Windows user SID."
    }
    return [string]$sid
}

function Get-CurrentWindowsTokenOwnerSidString {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity -and $identity.Owner -and $identity.Owner.Value) {
        return [string]$identity.Owner.Value
    }
    return Get-CurrentWindowsUserSidString
}

function New-PrivateRootDirectorySecurity([System.Security.Principal.SecurityIdentifier]$CurrentSid, [bool]$IncludeOwner = $false) {
    $sec = New-Object System.Security.AccessControl.DirectorySecurity
    if ($IncludeOwner) {
        $sec.SetOwner($CurrentSid)
    }
    $sec.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $CurrentSid,
        [System.Security.AccessControl.FileSystemRights]::FullControl,
        ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
        [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow
    )
    $sec.AddAccessRule($rule)
    return $sec
}

function Get-ItemOwnerSidString([System.IO.FileSystemInfo]$Item) {
    $sec = $Item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)
    $owner = $sec.GetOwner([System.Security.Principal.SecurityIdentifier])
    if (-not $owner) { return "" }
    return [string]$owner.Value
}

function Test-RootPrivateDirAclClean([System.IO.DirectoryInfo]$Dir, [string]$CurrentSid) {
    try {
        $sec = $Dir.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
        if (-not $sec.AreAccessRulesProtected) { return $false }
        $rules = @($sec.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
        if ($rules.Count -eq 0) { return $false }
        $hasCurrentFull = $false
        $requiredInherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
        foreach ($r in $rules) {
            if ($r.IdentityReference.Value -ne $CurrentSid) { return $false }
            if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { return $false }
            if (($r.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl -and
                (($r.InheritanceFlags -band $requiredInherit) -eq $requiredInherit) -and
                $r.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None) {
                $hasCurrentFull = $true
            }
        }
        return $hasCurrentFull
    } catch {
        return $false
    }
}

function Test-ChildPrivateAclClean([System.IO.FileSystemInfo]$Item, [string]$CurrentSid) {
    try {
        $sec = $Item.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
        if ($sec.AreAccessRulesProtected) { return $false }
        $rules = @($sec.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
        if ($rules.Count -eq 0) { return $false }
        $hasInheritedCurrentFull = $false
        foreach ($r in $rules) {
            if (-not $r.IsInherited) { return $false }
            if ($r.IdentityReference.Value -ne $CurrentSid) { return $false }
            if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { return $false }
            if (($r.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl) {
                $hasInheritedCurrentFull = $true
            }
        }
        return $hasInheritedCurrentFull
    } catch {
        return $false
    }
}

function Test-FileReadableByCurrentUser([string]$FilePath) {
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        return $true
    } catch {
        return $false
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

function Repair-WindowsPrivateStateAcl {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DirPath,
        [switch]$VerifyOnly,
        [switch]$CreateIfMissing
    )

    $trimmed = if ($DirPath) { $DirPath.Trim() } else { "" }
    if (-not $trimmed -or $trimmed.StartsWith("\\") -or $trimmed -notmatch '^[A-Za-z]:[\\/]') {
        throw "Refusing ACL operation on non-local Windows path: $DirPath"
    }
    $fullPath = [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\')
    if ($fullPath -match '^[A-Za-z]:$') {
        throw "Refusing ACL operation on drive root: $fullPath"
    }

    $currentSidStr = Get-CurrentWindowsUserSidString
    $currentSid = New-Object System.Security.Principal.SecurityIdentifier($currentSidStr)
    $tokenOwnerSidStr = Get-CurrentWindowsTokenOwnerSidString
    $isElevatedAdminToken = ($tokenOwnerSidStr -eq "S-1-5-32-544" -and $tokenOwnerSidStr -ne $currentSidStr)
    $wasNewlyCreated = $false

    if (-not (Test-Path -LiteralPath $fullPath)) {
        if ($CreateIfMissing -and -not $VerifyOnly) {
            New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
            $wasNewlyCreated = $true
        } else {
            return [PSCustomObject]@{
                ok                   = $false
                code                 = "STATE_DIR_NOT_FOUND"
                path                 = $fullPath
                ownerSid             = $currentSidStr
                directoriesChecked   = 0
                filesChecked         = 0
                repairedDirs         = 0
                repairedFiles        = 0
                damagedDirs          = @()
                damagedFiles         = @()
                unreadableFiles      = @()
                skippedReparsePoints = @()
                foreignOwnerPaths    = @()
            }
        }
    }

    $rootInfo = [System.IO.DirectoryInfo]::new($fullPath)
    if (Test-IsReparsePoint $rootInfo) {
        throw "UNSAFE_STATE_DIR_REPARSE_POINT:$fullPath"
    }
    $rootOwnerSid = Get-ItemOwnerSidString $rootInfo
    if ($wasNewlyCreated) {
        # Under an elevated Administrator token, NTFS assigns TokenOwner (BUILTIN\Administrators, S-1-5-32-544)
        # to newly created directories. Only set Owner when the newly created directory has that elevated
        # TokenOwner; under a standard user token Owner is already $currentSidStr and calling SetOwner throws
        # UnauthorizedAccessException without SeRestorePrivilege.
        $needOwnerFix = ($isElevatedAdminToken -and $rootOwnerSid -eq $tokenOwnerSidStr)
        $initSec = New-PrivateRootDirectorySecurity -CurrentSid $currentSid -IncludeOwner $needOwnerFix
        $rootInfo.SetAccessControl($initSec)
        if ($needOwnerFix) {
            $rootOwnerSid = Get-ItemOwnerSidString $rootInfo
        }
    }
    if ($rootOwnerSid -ne $currentSidStr) {
        throw "FOREIGN_OWNER_STATE_DIR:expected=$currentSidStr,actual=$rootOwnerSid,path=$fullPath"
    }

    $dirsChecked = 1
    $filesChecked = 0
    $repairedDirs = if ($wasNewlyCreated) { 1 } else { 0 }
    $repairedFiles = 0
    $damagedDirs = New-Object System.Collections.Generic.List[string]
    $damagedFiles = New-Object System.Collections.Generic.List[string]
    $unreadableFiles = New-Object System.Collections.Generic.List[string]
    $skippedReparse = New-Object System.Collections.Generic.List[string]
    $foreignOwners = New-Object System.Collections.Generic.List[string]

    if (-not (Test-RootPrivateDirAclClean $rootInfo $currentSidStr)) {
        if ($VerifyOnly) {
            $damagedDirs.Add($rootInfo.FullName)
        } else {
            $rootSec = New-PrivateRootDirectorySecurity -CurrentSid $currentSid -IncludeOwner $false
            $rootInfo.SetAccessControl($rootSec)
            $repairedDirs += 1
        }
    }

    $queue = New-Object System.Collections.Generic.Queue[System.IO.DirectoryInfo]
    $queue.Enqueue($rootInfo)

    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        $subDirs = @()
        $childFiles = @()
        try {
            $subDirs = @($cur.EnumerateDirectories())
            $childFiles = @($cur.EnumerateFiles())
        } catch {
            $damagedDirs.Add($cur.FullName)
            continue
        }

        foreach ($sub in $subDirs) {
            if (Test-IsReparsePoint $sub) {
                $skippedReparse.Add($sub.FullName)
                continue
            }
            $dirsChecked += 1
            $ownerSid = ""
            try { $ownerSid = Get-ItemOwnerSidString $sub } catch { $ownerSid = "" }
            $isElevatedOwnedChild = ($isElevatedAdminToken -and $ownerSid -eq $tokenOwnerSidStr)
            if ($ownerSid -ne $currentSidStr -and -not $isElevatedOwnedChild) {
                $foreignOwners.Add($sub.FullName)
                continue
            }
            $cleanAcl = Test-ChildPrivateAclClean $sub $currentSidStr
            if ($isElevatedOwnedChild) {
                if ($VerifyOnly) {
                    if (-not $cleanAcl) { $damagedDirs.Add($sub.FullName) }
                } else {
                    $sec = New-Object System.Security.AccessControl.DirectorySecurity
                    $sec.SetOwner($currentSid)
                    $sec.SetAccessRuleProtection($false, $false)
                    $sub.SetAccessControl($sec)
                    $repairedDirs += 1
                }
            } elseif (-not $cleanAcl) {
                if ($VerifyOnly) {
                    $damagedDirs.Add($sub.FullName)
                } else {
                    $sec = New-Object System.Security.AccessControl.DirectorySecurity
                    $sec.SetAccessRuleProtection($false, $false)
                    $sub.SetAccessControl($sec)
                    $repairedDirs += 1
                }
            }
            $queue.Enqueue($sub)
        }

        foreach ($file in $childFiles) {
            if (Test-IsReparsePoint $file) {
                $skippedReparse.Add($file.FullName)
                continue
            }
            $filesChecked += 1
            $ownerSid = ""
            try { $ownerSid = Get-ItemOwnerSidString $file } catch { $ownerSid = "" }
            $isElevatedOwnedChild = ($isElevatedAdminToken -and $ownerSid -eq $tokenOwnerSidStr)
            if ($ownerSid -ne $currentSidStr -and -not $isElevatedOwnedChild) {
                $foreignOwners.Add($file.FullName)
                continue
            }
            $cleanAcl = Test-ChildPrivateAclClean $file $currentSidStr
            $readable = Test-FileReadableByCurrentUser $file.FullName
            if ($isElevatedOwnedChild) {
                if ($VerifyOnly) {
                    if (-not $cleanAcl -or -not $readable) {
                        $damagedFiles.Add($file.FullName)
                        if (-not $readable) { $unreadableFiles.Add($file.FullName) }
                    }
                } else {
                    $sec = New-Object System.Security.AccessControl.FileSecurity
                    $sec.SetOwner($currentSid)
                    $sec.SetAccessRuleProtection($false, $false)
                    $file.SetAccessControl($sec)
                    $repairedFiles += 1
                    if (-not (Test-FileReadableByCurrentUser $file.FullName)) {
                        $unreadableFiles.Add($file.FullName)
                    }
                }
            } elseif (-not $cleanAcl -or -not $readable) {
                if ($VerifyOnly) {
                    $damagedFiles.Add($file.FullName)
                    if (-not $readable) { $unreadableFiles.Add($file.FullName) }
                } else {
                    $sec = New-Object System.Security.AccessControl.FileSecurity
                    $sec.SetAccessRuleProtection($false, $false)
                    $file.SetAccessControl($sec)
                    $repairedFiles += 1
                    if (-not (Test-FileReadableByCurrentUser $file.FullName)) {
                        $unreadableFiles.Add($file.FullName)
                    }
                }
            }
        }
    }

    $ok = ($foreignOwners.Count -eq 0 -and $unreadableFiles.Count -eq 0 -and (-not $VerifyOnly -or ($damagedDirs.Count -eq 0 -and $damagedFiles.Count -eq 0)))
    $code = if ($foreignOwners.Count -gt 0) {
        "FOREIGN_OWNER_DETECTED"
    } elseif ($unreadableFiles.Count -gt 0) {
        "UNREADABLE_FILES_REMAIN"
    } elseif ($VerifyOnly -and ($damagedDirs.Count -gt 0 -or $damagedFiles.Count -gt 0)) {
        "ACL_REPAIR_NEEDED"
    } else {
        "OK"
    }

    return [PSCustomObject]@{
        ok                   = $ok
        code                 = $code
        path                 = $fullPath
        ownerSid             = $currentSidStr
        directoriesChecked   = $dirsChecked
        filesChecked         = $filesChecked
        repairedDirs         = $repairedDirs
        repairedFiles        = $repairedFiles
        damagedDirs          = @($damagedDirs)
        damagedFiles         = @($damagedFiles)
        unreadableFiles      = @($unreadableFiles)
        skippedReparsePoints = @($skippedReparse)
        foreignOwnerPaths    = @($foreignOwners)
    }
}

function Get-HappyShortcutName([string]$Instance) {
    if ($Instance -eq 'default') { return 'Happy.lnk' }
    return "Happy ($Instance).lnk"
}

function Remove-HappyShortcuts([string]$Desktop, [string]$InstallDir, [string]$Instance) {
    if (-not $Desktop -or -not [IO.Directory]::Exists($Desktop)) { return }
    $shell = New-Object -ComObject WScript.Shell
    $names = @((Get-HappyShortcutName $Instance), "Happy Client ($Instance).lnk",
        "Happy 本机配置 ($Instance).lnk", "Happy 本机服务管理 ($Instance).lnk")
    foreach ($name in $names) {
        $path = Join-Path $Desktop $name
        if (-not [IO.File]::Exists($path)) { continue }
        $link = $shell.CreateShortcut($path)
        if ($link.TargetPath -in @("$InstallDir\HappyDesktop.exe", "$InstallDir\Open-Happy-Web.cmd",
            "$InstallDir\Open-Happy-Console.cmd", "$InstallDir\scripts\Open-Happy-Web.cmd",
            "$InstallDir\本机服务管理.cmd")) {
            [IO.File]::Delete($path)
        }
    }
}

# Explorer can keep a deleted shortcut visible until the desktop directory refreshes.
function Update-HappyDesktopIcons([string]$Desktop) {
    if (-not $Desktop -or -not [IO.Directory]::Exists($Desktop)) { return }
    try {
        if (-not ('Happy.DesktopShell' -as [type])) {
            Add-Type -Namespace Happy -Name DesktopShell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern void SHChangeNotify(int change, uint flags, string path, IntPtr reserved);
'@
        }
        # SHCNE_UPDATEDIR with SHCNF_PATHW | SHCNF_FLUSHNOWAIT.
        [Happy.DesktopShell]::SHChangeNotify(0x1000, 0x2005, $Desktop, [IntPtr]::Zero)
    } catch {
        Write-Warning "请按 F5 刷新桌面。$($_.Exception.Message)"
    }
}

function Remove-HappyLegacyCommands([string]$InstallDir) {
    foreach ($name in 'Start-Happy','Stop-Happy','Restart-Happy','Status-Happy','Open-Happy-Web','Open-Happy-Console',
        'Repair-Happy','Uninstall-Happy','本机服务管理','查看服务状态','启动服务','停止服务') {
        [IO.File]::Delete("$InstallDir\$name.cmd")
    }
}

function Get-LoopbackPortOwnerInfo([int]$Port) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
        if ($conn -and $conn.OwningProcess) {
            $ownerPid = [int]$conn.OwningProcess
            $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
            return [PSCustomObject]@{
                inUse       = $true
                pid         = $ownerPid
                processName = if ($proc) { $proc.ProcessName } else { "unknown" }
            }
        }
    } catch {}
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return [PSCustomObject]@{ inUse = $false; pid = $null; processName = "" }
    } catch {
        return [PSCustomObject]@{ inUse = $true; pid = $null; processName = "unknown" }
    } finally {
        if ($listener) { $listener.Stop() }
    }
}

function Find-HappyInstanceLaunchers([string]$InstallDir) {
    (Inspect-HappyInstanceProcesses $InstallDir).LauncherProcesses
}

function Inspect-HappyInstanceProcesses([string]$TargetInstallDir) {
    $fullDir = [System.IO.Path]::GetFullPath($TargetInstallDir).TrimEnd('\')
    $dirPrefix = $fullDir + '\'
    $configFile = [System.IO.Path]::GetFullPath((Join-Path $fullDir "config.json"))
    $stateDir = Join-Path $fullDir "state"
    if (Test-Path -LiteralPath $configFile -PathType Leaf) {
        try {
            $cfgObj = Get-Content -Raw -Encoding UTF8 $configFile | ConvertFrom-Json
            if ($cfgObj -and $cfgObj.windowsStateDir) {
                $stateDir = [System.IO.Path]::GetFullPath([string]$cfgObj.windowsStateDir).TrimEnd('\')
            }
        } catch {}
    }
    $dotsPrefix = ([System.IO.Path]::GetFullPath((Join-Path $stateDir "dots")).TrimEnd('\') + '\')
    $codexDotsPrefix = ([System.IO.Path]::GetFullPath((Join-Path $stateDir "codex-dots")).TrimEnd('\') + '\')
    $serverScript = [System.IO.Path]::GetFullPath((Join-Path $fullDir "launcher\server.mjs"))
    $workerScript = [System.IO.Path]::GetFullPath((Join-Path $fullDir "worker-win\worker-bootstrap.mjs"))
    $hostedDotScript = [System.IO.Path]::GetFullPath((Join-Path $fullDir "worker-win\packages\happy-cli\bin\happy-hosted-dot.mjs"))
    $desktopExeRoot = [System.IO.Path]::GetFullPath((Join-Path $fullDir "HappyDesktop.exe"))
    $desktopExeSub = [System.IO.Path]::GetFullPath((Join-Path $fullDir "desktop\HappyDesktop.exe"))

    $recordedLauncherPid = $null
    $launcherPidFile = Join-Path $fullDir "launcher.pid"
    if (Test-Path -LiteralPath $launcherPidFile -PathType Leaf) {
        $rawPid = (Get-Content -Raw -ErrorAction SilentlyContinue $launcherPidFile)
        if ($rawPid -and ($rawPid.Trim() -match '^\d+$')) { $recordedLauncherPid = [int]$rawPid.Trim() }
    }
    $recordedWorkerPid = $null
    $workerPidFile = Join-Path $stateDir "worker.pid"
    if (Test-Path -LiteralPath $workerPidFile -PathType Leaf) {
        $rawWPid = (Get-Content -Raw -ErrorAction SilentlyContinue $workerPidFile)
        if ($rawWPid -and ($rawWPid.Trim() -match '^\d+$')) { $recordedWorkerPid = [int]$rawWPid.Trim() }
    }

    # PID files are hints only. Match the bundled executable, entry point and config as complete arguments.
    $node = Join-Path $fullDir 'runtime-win\node.exe'
    $nodeArg = '^"?' + [regex]::Escape($node) + '"?\s+"?'
    $configArg = '\s+--config\s+"?' + [regex]::Escape($configFile) + '"?(?:\s|$)'
    $launcherPattern = $nodeArg + [regex]::Escape($serverScript) + '"?' + $configArg
    $workerPattern = $nodeArg + [regex]::Escape($workerScript) + '"?\s+run' + $configArg
    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop)

    $byPid = @{}
    $byParent = @{}
    foreach ($proc in $allProcs) {
        $pidInt = [int]$proc.ProcessId
        $ppidInt = [int]$proc.ParentProcessId
        $byPid[$pidInt] = $proc
        if (-not $byParent.ContainsKey($ppidInt)) {
            $byParent[$ppidInt] = New-Object System.Collections.Generic.List[int]
        }
        $byParent[$ppidInt].Add($pidInt)
    }

    $hostedDotRoots = New-Object 'System.Collections.Generic.HashSet[int]'
    $activeTaskRoots = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($proc in $allProcs) {
        $pidInt = [int]$proc.ProcessId
        if ($pidInt -eq $PID) { continue }
        $exe = if ($proc.ExecutablePath) { [string]$proc.ExecutablePath } else { "" }
        $cmd = if ($proc.CommandLine) { [string]$proc.CommandLine } else { "" }
        $exeUnderDir = ($exe.Length -gt 0 -and $exe.StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase))
        $isHostedDot = $exe -eq $node -and $cmd -match ($nodeArg + [regex]::Escape($hostedDotScript) + '"?(?:\s|$)')
        if ($isHostedDot) {
            [void]$hostedDotRoots.Add($pidInt)
            continue
        }
        $isDetachedTaskRoot = (
            $exeUnderDir -and (
                ($cmd.IndexOf("packages\happy-cli\dist\index.mjs", [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or
                ($cmd.IndexOf("packages\happy-cli\bin\happy.mjs", [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
            )
        )
        if ($isDetachedTaskRoot) { [void]$activeTaskRoots.Add($pidInt) }
    }

    # Descendants of verified Hosted Dot producers (codex app-server, stdio MCP gateways, conhost)
    $hostedDotTreePids = New-Object 'System.Collections.Generic.HashSet[int]'
    $queue = New-Object 'System.Collections.Generic.Queue[int]'
    foreach ($rootPid in $hostedDotRoots) {
        if ($hostedDotTreePids.Add($rootPid)) { $queue.Enqueue($rootPid) }
    }
    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        if ($byParent.ContainsKey($cur)) {
            foreach ($childPid in $byParent[$cur]) {
                if ($byPid[$childPid].CreationDate -ge $byPid[$cur].CreationDate -and $hostedDotTreePids.Add($childPid)) { $queue.Enqueue($childPid) }
            }
        }
    }

    # Descendants of detached Happy coding tasks (index.mjs -> codex app-server -> happy-mcp.mjs)
    # MUST always be protected as ActiveTaskProcesses and never misclassified as HostedDotProcesses.
    $activeTaskTreePids = New-Object 'System.Collections.Generic.HashSet[int]'
    $taskQueue = New-Object 'System.Collections.Generic.Queue[int]'
    foreach ($rootPid in $activeTaskRoots) {
        if (-not $hostedDotTreePids.Contains($rootPid) -and $activeTaskTreePids.Add($rootPid)) {
            $taskQueue.Enqueue($rootPid)
        }
    }
    while ($taskQueue.Count -gt 0) {
        $cur = $taskQueue.Dequeue()
        if ($byParent.ContainsKey($cur)) {
            foreach ($childPid in $byParent[$cur]) {
                if (-not $hostedDotTreePids.Contains($childPid) -and $activeTaskTreePids.Add($childPid)) {
                    $taskQueue.Enqueue($childPid)
                }
            }
        }
    }

    $desktopProcs = @()
    $launcherProcs = @()
    $workerProcs = @()
    $hostedDotRootEntries = @()
    $hostedDotProcs = @()
    $activeTaskProcs = @()
    $otherDirProcs = @()

    foreach ($proc in $allProcs) {
        $pidInt = [int]$proc.ProcessId
        if ($pidInt -eq $PID) { continue }
        $exe = if ($proc.ExecutablePath) { [string]$proc.ExecutablePath } else { "" }
        $cmd = if ($proc.CommandLine) { [string]$proc.CommandLine } else { "" }
        $exeUnderDir = ($exe.Length -gt 0 -and $exe.StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase))

        $isDesktop = $exe -eq $desktopExeRoot -or $exe -eq $desktopExeSub
        $cmdTargetsLauncher = $exe -eq $node -and $cmd -match $launcherPattern
        $cmdTargetsWorker = $exe -eq $node -and $cmd -match $workerPattern
        $isOrphanHostedGateway = $exe -eq $node -and $cmd.Contains("assistant-hosted-") -and $cmd.Contains($dotsPrefix)
        $isOrphanHostedCodex = $exeUnderDir -and $proc.Name -eq 'codex.exe' -and $cmd.Contains($codexDotsPrefix)
        $isDetachedHappyTask = (
            $activeTaskTreePids.Contains($pidInt) -or (
                $exeUnderDir -and -not $hostedDotTreePids.Contains($pidInt) -and ($proc.Name -ieq "codex.exe")
            )
        )

        $entry = [PSCustomObject]@{
            ProcessId       = $pidInt
            Created         = $proc.CreationDate
            ParentProcessId = [int]$proc.ParentProcessId
            Name            = [string]$proc.Name
            ExecutablePath  = $exe
            CommandLine     = $cmd
        }

        if ($isDesktop) {
            $desktopProcs += $entry
        } elseif ($cmdTargetsLauncher) {
            $launcherProcs += $entry
        } elseif ($cmdTargetsWorker) {
            $workerProcs += $entry
        } elseif ($hostedDotRoots.Contains($pidInt)) {
            $hostedDotRootEntries += $entry
            $hostedDotProcs += $entry
        } elseif ($hostedDotTreePids.Contains($pidInt) -or $isOrphanHostedGateway -or $isOrphanHostedCodex) {
            $hostedDotProcs += $entry
        } elseif ($isDetachedHappyTask) {
            $activeTaskProcs += $entry
        } elseif ($exeUnderDir) {
            $otherDirProcs += $entry
        }
    }

    return [PSCustomObject]@{
        DesktopProcesses       = @($desktopProcs)
        LauncherProcesses      = @($launcherProcs)
        WorkerProcesses        = @($workerProcs)
        HostedDotRoots         = @($hostedDotRootEntries)
        HostedDotProcesses     = @($hostedDotProcs)
        ActiveTaskProcesses    = @($activeTaskProcs)
        OtherDirProcesses      = @($otherDirProcs)
        RecordedLauncherPid    = $recordedLauncherPid
        RecordedWorkerPid      = $recordedWorkerPid
    }
}

function Stop-HappyInstanceDesktopGracefully([string]$TargetInstallDir, [int]$WaitSeconds = 8) {
    $desktopExe = Join-Path $TargetInstallDir "HappyDesktop.exe"
    if (-not (Test-Path -LiteralPath $desktopExe -PathType Leaf)) {
        $desktopExe = Join-Path $TargetInstallDir "desktop\HappyDesktop.exe"
    }
    if (Test-Path -LiteralPath $desktopExe -PathType Leaf) {
        try {
            $quitProc = Start-Process -FilePath $desktopExe -ArgumentList @("--install-dir", ('"' + $TargetInstallDir + '"'), "--quit-desktop") -WindowStyle Hidden -PassThru -ErrorAction Stop
            if ($quitProc) { [void]$quitProc.WaitForExit([Math]::Max(1000, $WaitSeconds * 1000)) }
        } catch {}
    }
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    while ((Get-Date) -lt $deadline) {
        $rem = @((Inspect-HappyInstanceProcesses $TargetInstallDir).DesktopProcesses)
        if ($rem.Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return ((@((Inspect-HappyInstanceProcesses $TargetInstallDir).DesktopProcesses)).Count -eq 0)
}

function Get-HappyDaemonPort($InstallDir, $WorkerIds) {
    $path = Join-Path $InstallDir 'state\happy\daemon.state.json'
    if (-not $WorkerIds -or -not (Test-Path -LiteralPath $path)) { return }
    $ds = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($ds.pid -in $WorkerIds -and $ds.httpPort -ge 1024 -and $ds.httpPort -le 65535) {
        $conn = Get-NetTCPConnection -LocalPort $ds.httpPort -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0','::' -and $_.OwningProcess -eq $ds.pid }
        if ($conn) { return [int]$ds.httpPort }
    }
}

function Test-HappyActiveTasks($InstallDir, $Processes) {
    if ($Processes.ActiveTaskProcesses.Count) { return $true }
    $daemonPort = Get-HappyDaemonPort $InstallDir $Processes.WorkerProcesses.ProcessId
    if ($daemonPort) {
        $list = Invoke-RestMethod -Uri "http://127.0.0.1:$daemonPort/list" -Method Post -ContentType 'application/json' -Body '{}' -MaximumRedirection 0 -TimeoutSec 3
        if ($list.children.Count) { return $true }
    }
    $status = Join-Path $InstallDir 'state\dot-status.json'
    if (Test-Path -LiteralPath $status) {
        $dot = Get-Content -LiteralPath $status -Encoding UTF8 -Raw | ConvertFrom-Json
        if ($dot.pid -in $Processes.WorkerProcesses.ProcessId) {
            if ($dot.inFlightCount -gt 0) { return $true }
            if ($dot.executions -and @($dot.executions.PSObject.Properties).Count) { return $true }
            if ($dot.phases -and 'running' -in $dot.phases.PSObject.Properties.Value) { return $true }
        }
    }
    return $false
}

function Assert-HappyNativePaths($Root, $Config) {
    $Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ($Root -notmatch '^[a-z]:\\.' -or $Root -in @($env:USERPROFILE,$env:WINDIR,$env:LOCALAPPDATA,$env:ProgramFiles) -or
        $Config.runtimeMode -ne 'windows' -or $Config.windowsStateDir -ne "$Root\state" -or
        $Config.windowsRuntimeDir -ne "$Root\runtime-win" -or $Config.windowsWorkerDir -ne "$Root\worker-win") {
        throw "INSTANCE_PATH_MISMATCH: $Root"
    }
    foreach ($path in @($Root,"$Root\config.json","$Root\state","$Root\state\dots","$Root\state\happy","$Root\scripts","$Root\worker-win","$Root\runtime-win","$Root\launcher")) {
        if ((Test-Path -LiteralPath $path) -and (Test-IsReparsePoint (Get-Item -LiteralPath $path -Force))) {
            throw "UNSAFE_REPARSE_POINT: $path"
        }
    }
}

# 62249c8 had no program manifest. Pin the original ZIP's hashed CLI and agent chunks
# by both name and content. Never mirror-delete the user's dist directory.
function Remove-HappyLegacyChunks($Root, $Checksums) {
    $current = [Collections.Generic.HashSet[string]]::new([IO.File]::ReadAllLines("$Root\program-files.txt"))
    foreach ($line in [IO.File]::ReadAllLines($Checksums)) {
        if ($line -notmatch '^([a-f0-9]{64})  (happy-agent/)?([\w.-]+-[\w-]{8}\.(?:[cm]js|d\.[cm]ts))$') { throw 'Invalid legacy chunk checksum' }
        $hash = $Matches[1]
        $name = $Matches[3]
        $packages = if ($Matches[2]) { 'packages/happy-agent','node_modules/happy-agent' } else { 'packages/happy-cli' }
        foreach ($package in $packages) {
            $file = "worker-win/$package/dist/$name"
            $path = "$Root/$file"
            if (!$current.Contains($file) -and [IO.File]::Exists($path) -and
                (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $hash) {
                [IO.File]::Delete($path)
            }
        }
    }
}

function Assert-HappyProgramDirs($Root, $Project) {
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    foreach ($name in 'launcher','scripts','runtime-win','worker-win') {
        $path = "$Root\$name"
        if ($Project -eq $path -or $Project.StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw "WORKSPACE_OVERLAP: $path"
        }
        if ([IO.Directory]::Exists($path)) { $pending.Push($path) }
    }
    while ($pending.Count) {
        $dir = [IO.DirectoryInfo]::new($pending.Pop())
        if (Test-IsReparsePoint $dir) { throw "UNSAFE_REPARSE_POINT: $dir" }
        if ([IO.File]::Exists("$dir\HappyDesktop.exe") -and [IO.File]::Exists("$dir\config.json")) {
            throw "NESTED_INSTALLATION: $dir"
        }
        foreach ($child in $dir.EnumerateDirectories()) { $pending.Push($child.FullName) }
    }
}

function Get-HappyUninstallKey([string]$Root) {
    $normalized = [IO.Path]::GetFullPath($Root).TrimEnd('\').ToLowerInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $suffix = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($normalized)),0,8).Replace('-','') }
    finally { $sha.Dispose() }
    return "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\HappyDesktop_$suffix"
}

function Assert-HappyPayload([string]$Root) {
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in [IO.File]::ReadAllLines("$Root\SHA256SUMS")) {
        if ($line -notmatch '^([a-f0-9]{64})  ([^:\\]+)$') { throw 'Invalid package checksum row' }
        $file = $Matches[2]
        $expected = $Matches[1]
        if ($file -match '(^/|(^|/)\.\.?(/|$))' -or !$seen.Add($file) -or
            (Get-FileHash -Algorithm SHA256 -LiteralPath "$Root\$file").Hash -ne $expected) {
            throw "Package integrity check failed: $file"
        }
    }
    foreach ($required in 'VERSION','HappyDesktop.exe','program-files.txt','scripts/install.ps1','worker-runtime-win-x64.tar.gz','runtime-win/node.exe') {
        if (!$seen.Contains($required)) { throw "Incomplete package: $required" }
    }
}
