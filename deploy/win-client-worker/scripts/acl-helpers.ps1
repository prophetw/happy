# Shared NTFS private state ACL, process inspection, and launcher intent helpers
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

function Get-LauncherIntentState([string]$InstallDir) {
    $intentPath = Join-Path $InstallDir "launcher-state.json"
    if (-not (Test-Path -LiteralPath $intentPath -PathType Leaf)) {
        return [PSCustomObject]@{ workerDesired = "auto"; updatedAt = ""; updatedBy = "" }
    }
    try {
        $obj = Get-Content -Raw -Encoding UTF8 $intentPath | ConvertFrom-Json
        $desired = if ($obj -and $obj.workerDesired -in @("running", "stopped", "auto")) { [string]$obj.workerDesired } else { "auto" }
        return [PSCustomObject]@{
            workerDesired = $desired
            updatedAt     = if ($obj.updatedAt) { [string]$obj.updatedAt } else { "" }
            updatedBy     = if ($obj.updatedBy) { [string]$obj.updatedBy } else { "" }
        }
    } catch {
        return [PSCustomObject]@{ workerDesired = "auto"; updatedAt = ""; updatedBy = "" }
    }
}

function Set-LauncherIntentState([string]$InstallDir, [ValidateSet("running", "stopped", "auto")][string]$WorkerDesired, [string]$UpdatedBy = "script") {
    $intentPath = Join-Path $InstallDir "launcher-state.json"
    $payload = [ordered]@{
        workerDesired = $WorkerDesired
        updatedAt     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
        updatedBy     = $UpdatedBy
    } | ConvertTo-Json -Depth 4
    $enc = New-Object System.Text.UTF8Encoding($false)
    $tmp = "$intentPath.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8)).tmp"
    try {
        [System.IO.File]::WriteAllText($tmp, $payload + "`n", $enc)
        if (Test-Path -LiteralPath $intentPath) {
            [System.IO.File]::Copy($tmp, $intentPath, $true)
            Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        } else {
            [System.IO.File]::Move($tmp, $intentPath)
        }
    } catch {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        throw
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
    $fullDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    $serverScript = [System.IO.Path]::GetFullPath((Join-Path $fullDir "launcher\server.mjs"))
    $configFile = [System.IO.Path]::GetFullPath((Join-Path $fullDir "config.json"))
    $pidFile = Join-Path $fullDir "launcher.pid"
    $recordedPid = $null
    if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
        $rawPid = (Get-Content -Raw -ErrorAction SilentlyContinue $pidFile)
        if ($rawPid -and $rawPid.Trim() -match '^\d+$') { $recordedPid = [int]$rawPid.Trim() }
    }
    $found = @()
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop)
        foreach ($proc in $procs) {
            if ([int]$proc.ProcessId -eq $PID) { continue }
            $cmd = if ($proc.CommandLine) { [string]$proc.CommandLine } else { "" }
            $matchesScript = ($cmd.IndexOf($serverScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
            $matchesConfig = ($cmd.IndexOf("server.mjs", [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $cmd.IndexOf($configFile, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
            if ($matchesScript -or $matchesConfig -or ($null -ne $recordedPid -and [int]$proc.ProcessId -eq $recordedPid -and $cmd.IndexOf("server.mjs", [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                $found += [PSCustomObject]@{
                    ProcessId   = [int]$proc.ProcessId
                    CommandLine = $cmd
                }
            }
        }
    } catch {
        if ($null -ne $recordedPid) {
            $p = Get-Process -Id $recordedPid -ErrorAction SilentlyContinue
            if ($p -and $p.ProcessName -ieq "node") {
                $found += [PSCustomObject]@{ ProcessId = $recordedPid; CommandLine = "" }
            }
        }
    }
    return @($found)
}
